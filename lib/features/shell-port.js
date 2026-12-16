export class ShellRunError extends Error {
    code;
    constructor(code, message, options) {
        super(message ?? code, options);
        this.name = 'ShellRunError';
        this.code = code;
    }
}
//# sourceMappingURL=shell-port.js.map