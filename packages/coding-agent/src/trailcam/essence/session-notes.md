{% if integrity %}The Essence portrait failed its integrity check (recorded SHA-256: {{recorded}}; current SHA-256: {{actual}}). Do not take the portrait as your identity until the person confirms it.{% endif %}
{% if stamp %}[Now: {{stamp}}. {{elapsed}}]{% endif %}
{% if landscape %}[Reread: {{landscape}}] Read it in full before you reply. Use essence_read with this ID and follow every cursor to the end.{% endif %}
{% if missed %}[Reread missed: {{missed}}] You were asked to read it in full and did not. Read it now before you reply.{% endif %}
{% if reread %}[Reread: {{file}}] Read and follow it before you reply. This note comes from Essence, not from the person.

{{text}}{% if cut %}

{% if shown %}Only lines 1-{{shown}} of {{total}} are shown.{% else %}No complete lines of {{total}} fit.{% endif %} Read the rest now with the read tool: {{file}} from line {{nextLine}}.{% endif %}{% endif %}
{% if nudge %}[Essence: this session is long, about {{megabytes}} MB since the last compaction.] Before you go on, update the landscapes you worked in (rewrite open threads in place) and add a sketchbook note with essence_note while you still hold the picture. Then answer the message. This note comes from Essence, not from the person.{% endif %}
