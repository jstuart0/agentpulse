import { useEffect, useState } from "react";

/** The value after it has held still for `ms`. */
export function useDebouncedValue<T>(value: T, ms: number): T {
	const [settled, setSettled] = useState(value);
	useEffect(() => {
		const id = setTimeout(() => setSettled(value), ms);
		return () => clearTimeout(id);
	}, [value, ms]);
	return settled;
}
