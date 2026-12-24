import { defineFacet } from "@p2/app/v1";
import { Slots } from "@p2/app/v1/web";
import { FileChangePanelLayer } from "./file-change-panel.tsx";
import { PruneSheetLayer } from "./prune-sheet.tsx";

export default defineFacet((_host, self) => {
	self.contribute(Slots, {
		"chat-panel:prune-checkpoints": PruneSheetLayer,
		"chat-panel:file-change": FileChangePanelLayer,
	});
});
