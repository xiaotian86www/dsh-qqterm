export const COMMAND_GROUPS = [
    { label: '会话', names: ['new', 'worktree', 'team', 'clear', 'compact', 'goal', 'sessions', 'to', 'pull', 'status'] },
    { label: '生成控制', names: ['stop', 'steer', 'unqueue', 'retry'] },
    { label: '模型与权限', names: ['model', 'reasoning', 'cost', 'preset', 'permission'] },
    { label: '文件与执行', names: ['ls', 'get', 'run'] },
    { label: '插件与帮助', names: ['plugins', 'help'] },
];
/** 命令所属分组：查表，未收录返回 undefined */
export function commandGroupOf(name) {
    for (const group of COMMAND_GROUPS) {
        if (group.names.includes(name))
            return group.label;
    }
    return undefined;
}
//# sourceMappingURL=catalog.js.map