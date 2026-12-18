# Security

mypi's guards (forced `rm`, irreversible actions, git, read before edit) catch an agent's mistakes.
They are not a sandbox, and a command written to get past them may succeed.

Still, a way past a guard that an agent could hit by accident is a bug worth knowing about, as is
anything in mypi that exposes data or runs what it should not. Please report it privately through
GitHub: the repository's **Security** tab, then **Report a vulnerability**. Include the command or
steps, and the mypi and Pi versions.
