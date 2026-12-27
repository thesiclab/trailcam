Regex: Rust, then PCRE2. `path`: `;`-separated file/dir/glob/URL; default `.`. Case-sensitive and gitignore-aware by default; `skip` paginates files.
One file can take a line range: `src/foo.ts:50-100`. A literal `\n` in the pattern matches across lines.
`*.ts` matches any depth, `dir/*.ts` only `dir`'s direct children. A `!glob` entry excludes files and folders below the searched paths (`src;!**/*.test.ts`).
{% if hasFind %}Behavior/unknown symbol → `find`; literals/regex → `grep`.{% endif %}
{% if eagerDelegation %}Multi-round search → {% if scoutAvailable %}Task + scout{% else %}Task{% endif %}, not chained calls.{% endif %}
