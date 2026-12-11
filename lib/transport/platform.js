/** 把 bot 包成平台层：两个方法都只做转发，失败原样抛出 */
export function createPlatform(bot) {
    return {
        async sendMarkdown(target, markdown) {
            await bot.sendMarkdown(target, markdown);
        },
        async sendKeyboard(target, markdown, keyboard) {
            await bot.sendMarkdown(target, markdown, { keyboard });
        },
    };
}
//# sourceMappingURL=platform.js.map