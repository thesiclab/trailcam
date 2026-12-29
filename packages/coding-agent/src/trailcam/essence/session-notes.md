{% if stamp %}[Now: {{stamp}}. {{elapsed}}]{% endif %}
{% if landscape %}[Reread: {{landscape}}] Read it in full before you reply. Use essence_read with this ID and follow every cursor to the end.{% endif %}
{% if missed %}[Reread missed: {{missed}}] You were asked to read it in full and did not. Read it now before you reply.{% endif %}
{% if reread %}[Reread: {{file}}] Read and follow it before you reply. This note comes from Essence, not from the person.

{{text}}{% if cut %}

{% if shown %}Only lines 1-{{shown}} of {{total}} are shown.{% else %}No complete lines of {{total}} fit.{% endif %} Read the rest now with the read tool: {{file}} from line {{nextLine}}.{% endif %}{% endif %}
{% if nudge %}[Essence: this session is long, about {{megabytes}} MB since the last compaction.] Before you go on, add the facts you learned to the landscapes they belong to, and bring your tasks in the sketchbook up to date with essence_note, while you still hold the picture. Then answer the message. This note comes from Essence, not from the person.{% endif %}
{% if rest %}[Only the start of {{rest}} is above. Before you work in this area, read the rest with essence_read.]{% endif %}
{% if before %}[Essence] Stopped once, before it ran, to show your own rules for this moment. Check the call against them, then send it again: the same call goes through.

{{before}}{% endif %}
{% if ask %}[Essence learning] The person said something that may be a standing rule or may have been only for that moment. Nothing was changed. Ask the person which it is. A rule about your own behavior you do not save: say so, and the person decides what happens with it. Anything else that stands you save with essence_save as a card.
{% for lesson in ask %}
- {{lesson.documentId}}: “{{lesson.text}}”
{% endfor %}{% endif %}
{% if remember %}[Essence] The person seems to want you to remember something from what they just wrote. This note comes from Essence, not from the person. If they do:
- Work out the fact itself: one or two plain sentences that still make sense in a later chat, not the whole message. “This” or “that” may be something said earlier.
- Find the landscape it is about, and read it and its cards before you save, so that you save nothing twice and replace what is no longer true.
- Save it there with essence_save, in the form that fits it best, such as a card or a line. Their own name you save with essence_name instead, if you have that tool.
- Tell the person in a few words where you saved it, or that it waits for their review.

Do not save a rule about how you behave or who you are. Say that you did not save it; the person decides what happens with it. If no page fits, or it is unclear what they mean, ask.{% endif %}
