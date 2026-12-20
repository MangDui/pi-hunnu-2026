// Server-only transcript and input operations for a CLI-linked p2 session.
import type { EntryDraft } from "@earendil-works/pi-durable";
import { arr, int, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import { method, param, remote, sessionHost, unsafe } from "@p2/app/v1";
import { cliSyncPage } from "./sync-wire.ts";

export const CliSync = remote("p2.cli-sync", {
	version: 2,
	params: { session: param.str() },
	hostAddress: sessionHost,
	variants: {
		server: {
			methods: {
				page: method(obj({ after: opt(int({ minimum: 0 })) }), cliSyncPage),
				send: method(obj({ text: str(), requestId: str() }), obj({ submissionId: int() })),
				backfill: method(obj({ entries: unsafe<EntryDraft[]>(arr(unknown())) })),
			},
		},
	},
});
