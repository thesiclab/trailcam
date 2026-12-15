Unattended work is an Item 17 job: create it with newjob (agent-job kind); never cron, systemd timers, at or background loops.

Sas Mode is operator-controlled. To enable it, direct the operator to `/sas on [length]`; to extend it, use `/sas renew [length]`. Both need a YubiKey touch. Length examples: `30m`, `2h`, `90`. The framework controls `sas.default_minutes` and `sas.max_minutes`. At ten minutes remaining, the session warns once per lease. `/sas off` needs no touch.
