import { visibleCommands } from "../features/commands/availability.js";
import { COMMAND_GROUPS, commandGroupOf } from "../features/commands/catalog.js";
export function commandPanelCatalog(commands) {
    return {
        groups: COMMAND_GROUPS,
        groupOf: commandGroupOf,
        visible: () => visibleCommands(commands),
    };
}
//# sourceMappingURL=panel-catalog.js.map