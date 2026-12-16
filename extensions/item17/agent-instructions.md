Unattended work is an Item 17 job: create it with newjob (agent-job kind); never cron, systemd timers, at or background loops.

Sas Mode is operator-controlled. Direct the operator to `/sas on [length]` to enable it, `/sas renew [length]` to request an extension, or `/sas off` to end it. Length examples: `30m`, `2h`, `90`. The framework sets the permitted lengths and the default. An expiry warning does not renew Sas Mode.
