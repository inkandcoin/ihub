"""Catalog for the launcher's command runner (``/api/commands*`` messages, errors and hints).

Keys are namespaced ``commands.<area>.<name>``. Dynamic values use ``{param}`` placeholders.
Logs and comments are intentionally not translated.
"""

EN = {
    # ---------------------------------------------------------------- errors
    "commands.err.command_required": "Choose a command first.",
    "commands.err.command_unknown": "No such command: {command}",
    "commands.err.command_unknown_hint": "Type a command name from /api/commands (plugins bring their own).",
    "commands.err.sub_required": "`{command}` needs a subcommand.",
    "commands.err.sub_required_hint": "Subcommands: {names}",
    "commands.err.sub_unknown": "`{command}` has no subcommand `{sub}`.",
    "commands.err.sub_unknown_hint": "Subcommands: {names}",
    "commands.err.bad_args": "{command}: bad arguments",
    "commands.err.needs_input": "{command} needs interactive input",
    "commands.err.needs_input_hint": "Run it in a terminal: `{command}`",
    "commands.err.failed": "{command} failed: {reason}",
    "commands.err.failed_hint": "Run it in a terminal to see the full message: `{command}`",
    "commands.err.exit_nonzero": "{command} exited with code {code}",
    "commands.err.exit_nonzero_hint": "Run it in a terminal to see the full output: `{command}`",
    "commands.err.interactive": "{command} is terminal-only",
    "commands.err.interactive_hint": "Run it in a terminal: `{command}`",
    "commands.err.argv_too_long": "Too many command arguments.",
    "commands.err.busy": "Another command is still running.",
    "commands.err.busy_hint": "Wait for it to finish, then run this one again.",
}

ZH = {
    # ---------------------------------------------------------------- errors
    "commands.err.command_required": "先选一条命令。",
    "commands.err.command_unknown": "没有这条命令：{command}",
    "commands.err.command_unknown_hint": "输入 /api/commands 里的命令名（插件会带来自己的命令）。",
    "commands.err.sub_required": "`{command}` 需要子命令。",
    "commands.err.sub_required_hint": "子命令：{names}",
    "commands.err.sub_unknown": "`{command}` 没有子命令 `{sub}`。",
    "commands.err.sub_unknown_hint": "子命令：{names}",
    "commands.err.bad_args": "{command}：参数不合法",
    "commands.err.needs_input": "{command} 需要交互输入",
    "commands.err.needs_input_hint": "请到终端里运行：`{command}`",
    "commands.err.failed": "{command} 执行失败：{reason}",
    "commands.err.failed_hint": "到终端里运行可以看到完整信息：`{command}`",
    "commands.err.exit_nonzero": "{command} 退出码 {code}",
    "commands.err.exit_nonzero_hint": "到终端里运行可以看到完整输出：`{command}`",
    "commands.err.interactive": "{command} 只能在终端里运行",
    "commands.err.interactive_hint": "请到终端里运行：`{command}`",
    "commands.err.argv_too_long": "命令参数太多了。",
    "commands.err.busy": "另一条命令还在运行。",
    "commands.err.busy_hint": "等它结束后再运行这条命令。",
}
