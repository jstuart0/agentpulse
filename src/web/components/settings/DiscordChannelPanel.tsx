import { useCallback, useEffect, useState } from "react";
import { useCopyFeedback } from "../../hooks/useCopyFeedback.js";
import { plainErrorMessage } from "../../lib/api-errors.js";
import { type ChannelStats, type NotificationChannelRecord, api } from "../../lib/api.js";

const field = "block w-full rounded border border-border bg-background px-3 py-2 mt-1";
const button = "rounded border border-border px-3 py-1 hover:bg-muted disabled:opacity-50";
type Entry = NotificationChannelRecord & { stats?: ChannelStats };

export function DiscordChannelPanel() {
	const endpoint = `${window.location.origin}/api/v1/channels/discord/interactions`;
	const { copy } = useCopyFeedback();
	const [channels, setChannels] = useState<Entry[]>([]);
	const [busy, setBusy] = useState(false);
	const [message, setMessage] = useState("");
	const load = useCallback(async () => {
		const result = await api.getChannels();
		const discord = result.channels.filter((channel) => channel.kind === "discord");
		const entries = await Promise.all(
			discord.map(async (channel) => {
				const stats = await api.getChannelStats(channel.id).catch(() => null);
				return { ...channel, stats: stats?.stats };
			}),
		);
		setChannels(entries);
	}, []);

	useEffect(() => {
		load().catch((error) => setMessage(plainErrorMessage(error)));
	}, [load]);

	async function run(action: () => Promise<unknown>, success: string) {
		setBusy(true);
		setMessage("");
		try {
			await action();
			await load();
			setMessage(success);
		} catch (error) {
			setMessage(plainErrorMessage(error));
		} finally {
			setBusy(false);
		}
	}

	function remove(channel: Entry) {
		const count = channel.stats?.assignedSessionCount;
		const warning = count === undefined
			? "Assigned sessions may stop receiving notifications."
			: `${count} assigned sessions will lose this destination.`;
		if (window.confirm(`Delete ${channel.label}? ${warning}`)) {
			run(() => api.deleteChannel(channel.id), "Channel deleted.");
		}
	}

	return (
		<fieldset disabled={busy} className="mt-3 space-y-4 text-sm">
			<p>
				Use an application-owned webhook for interactive buttons. Enroll first, then save this
				public HTTPS Interactions Endpoint URL in the Discord Developer Portal so Discord can
				verify it with a ping.
			</p>
			<div className="flex flex-wrap items-center gap-2">
				<code className="break-all text-xs">{endpoint}</code>
				<button type="button" className={button} onClick={() => copy(endpoint)}>
					Copy URL
				</button>
			</div>
			<p className="text-xs text-muted-foreground">
				Minimal hides prompts and allows declines only. Full shows redacted prompts and report
				notes. Anyone who can use the buttons can act with the channel owner’s permissions.
				Restrict access to trusted reviewers.
			</p>
			<form
				className="grid gap-3 sm:grid-cols-2"
				onSubmit={(event) => {
					event.preventDefault();
					const form = event.currentTarget;
					const data = new FormData(form);
					const read = (key: string) => String(data.get(key) ?? "").trim();
					run(async () => {
						await api.createChannel({
							kind: "discord",
							label: read("label"),
							webhookUrl: read("webhookUrl"),
							publicKey: read("publicKey"),
							botToken: read("botToken") || undefined,
							detail: read("detail") === "full" ? "full" : "minimal",
						});
						form.reset();
					}, "Channel enrolled. Save the endpoint in Discord, then send a test.");
				}}
			>
				<label>
					Label (optional)
					<input className={field} name="label" maxLength={80} />
				</label>
				<label>
					Webhook URL
					<input className={field} name="webhookUrl" type="password" autoComplete="off" required />
				</label>
				<label>
					Application public key
					<input className={field} name="publicKey" pattern="[a-fA-F0-9]{64}" required />
				</label>
				<label>
					Bot token (optional)
					<input className={field} name="botToken" type="password" autoComplete="off" />
				</label>
				<label>
					Message detail
					<select className={field} name="detail">
						<option value="minimal">Minimal</option>
						<option value="full">Full</option>
					</select>
				</label>
				<button type="submit" className={`${button} self-end py-2`}>
					Enroll Discord channel
				</button>
			</form>
			<p role="status">{message}</p>
			{channels.map((channel) => {
				const { id, label, config, stats } = channel;
				const full = config?.detail === "full";
				return (
					<div key={id} className="space-y-2 border-t border-border pt-3">
						<strong>{label}</strong>
						<p className="text-xs text-muted-foreground">
							Webhook {String(config?.webhookHint)} · Key {String(config?.publicKeyHint)}
						</p>
						{channel.needsRelink === "unowned_channel" && (
							<p>Unowned channel. Enroll again as a team member to enable approvals.</p>
						)}
						<p className="text-xs">
							{stats
								? `${stats.assignedSessionCount} sessions · ${stats.hitlOpen} open · ${stats.hitlResolved} resolved`
								: "Stats unavailable"}
						</p>
						<div className="flex flex-wrap items-center gap-2">
							<select
								aria-label={`Message detail for ${label}`}
								className={button}
								value={full ? "full" : "minimal"}
								onChange={(event) => {
									const detail = event.target.value === "full" ? "full" : "minimal";
									run(() => api.updateChannelConfig(id, { detail }), "Detail updated.");
								}}
							>
								<option value="minimal">Minimal</option>
								<option value="full">Full</option>
							</select>
							<button
								type="button"
								className={button}
								onClick={() => run(() => api.testChannel(id), "Test sent.")}
							>
								Test
							</button>
							<button type="button" className={button} onClick={() => remove(channel)}>
								Delete
							</button>
						</div>
					</div>
				);
			})}
		</fieldset>
	);
}
