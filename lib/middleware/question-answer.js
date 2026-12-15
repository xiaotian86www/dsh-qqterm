export function questionAnswer(submitText) {
    return async (ctx, next) => {
        // 链路前面已由 accessPolicy 拦掉非私聊消息，这里 scope 恒为 c2c
        if (submitText(ctx.message.senderId, ctx.message.content)) {
            // 答案消息被截获（不再走到 bot.on('message')）；回复凭证已由链路上的
            // replyRecorder 登记过，这里不再单独补录。
            ctx.stop('question-answer');
            return;
        }
        await next();
    };
}
//# sourceMappingURL=question-answer.js.map