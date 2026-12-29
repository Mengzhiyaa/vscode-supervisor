import { redactLogMessage } from '../logging/logSinks';

// Match exact names. A runtime-specific prefix can also cover private credentials.
const diagnosticVariables = new Set([
    'PATH',
    'PATHEXT',
    'SHELL',
    'LANG',
    'LC_ALL',
    'TMPDIR',
    'TEMP',
    'TMP',
    'LD_LIBRARY_PATH',
    'DYLD_LIBRARY_PATH',
    'VIRTUAL_ENV',
    'CONDA_PREFIX',
    'PYTHONHOME',
    'PYTHONPATH',
    'R_HOME',
    'R_LIBS',
    'R_LIBS_USER',
    'R_LIBS_SITE',
    'JUPYTER_PATH',
    'JUPYTER_CONFIG_DIR',
]);

const sensitiveName = /token|password|passwd|secret|key|credential|auth/i;
const inlineCommand = /^(?:-[ce]|--eval|--command)$/;

function hidesValue(option: string): boolean {
    return inlineCommand.test(option) || (option.startsWith('-') && sensitiveName.test(option));
}

export function redactLaunchText(text: string): string {
    return redactLogMessage(
        text
            .replace(/(\b[a-z][\w+.-]{0,31}:\/\/)[^\s/?#]*@/gi, '$1<redacted>@')
            .replace(/([?&](?:sig|signature)=)[^&#\s]+/gi, '$1<redacted>')
            .replace(
                /((?:^|\s)(?:--?[\w.-]*(?:token|password|passwd|secret|key|credential|auth)[\w.-]*|-[ce]|--eval|--command)\s+)("[^"]*"|'[^']*'|\S+)/gi,
                '$1<redacted>',
            )
            .replace(
                /((?:^|[^\w.-])(?:[\w.-]*(?:token|password|passwd|secret|key|credential|auth)[\w.-]*|--eval|--command)["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'[^']*'|[^\s;&|,}]+)/gi,
                '$1<redacted>',
            ),
    );
}

export function redactLaunchArgs(argv: readonly string[]): string[] {
    return argv.map((arg, index) => {
        const previous = argv[index - 1];
        if (previous && hidesValue(previous)) {
            return '<redacted>';
        }
        const equals = arg.indexOf('=');
        if (equals > 0 && hidesValue(arg.slice(0, equals))) {
            return arg.slice(0, equals + 1) + '<redacted>';
        }
        return redactLaunchText(arg);
    });
}

export function redactLaunchEnv(env: Record<string, string>): Record<string, string> {
    return Object.fromEntries(
        Object.entries(env).map(([name, value]) => [
            name,
            diagnosticVariables.has(name.toUpperCase())
                ? redactLaunchText(value)
                : value
                  ? '<set>'
                  : '<empty>',
        ]),
    );
}
