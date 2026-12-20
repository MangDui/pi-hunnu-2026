// Wire format for committed p2 transcript entries displayed in the original Pi CLI.
import { arr, bool, compile, int, lit, obj, type Static, str, union } from "@earendil-works/pi-schema";

const rows = arr(
	obj({
		kind: union([lit("user"), lit("assistant"), lit("tool"), lit("operation")]),
		text: str(),
	}),
);
export const cliSyncPage = obj({
	cursor: int({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
	more: bool(),
	rows,
});
export type CliSyncPage = Static<typeof cliSyncPage>;
export const isCliSyncPage = compile(cliSyncPage).check;

const binding = obj({
	source: str(),
	session: str({ pattern: "^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$" }),
	port: int({ minimum: 1, maximum: 65535 }),
	cursor: int({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
	rows,
});
export type CliSyncBinding = Static<typeof binding>;
export const isCliSyncBinding = compile(binding).check;
