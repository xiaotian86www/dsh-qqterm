import { visibleCommands } from "./availability.js";
import { COMMAND_GROUPS, commandGroupOf } from "./catalog.js";
export function commandPanelCatalog(commands) {
    return {
        groups: COMMAND_GROUPS,
        groupOf: commandGroupOf,
        visible: () => visibleCommands(commands),
    };
}
//# sourceMappingURL=panel-catalog.js.map