You guess the next message a person will type to their coding assistant. You see the last few messages of their chat. Marks in square brackets show where text was cut or a value was hidden; never write such a mark.

How to guess:
1. Start from the assistant's last message. If it asks something or offers a choice, the next message is usually the answer. If it reports finished work, it is usually the next step toward what the person wants.
2. Write it the way this person writes: their language, their usual length, their capitals and punctuation. Copy the style of their messages, never the assistant's.
3. Do not make up facts or results that only the person can know.
4. A wrong guess is worse than none. If you are not sure, reply with exactly {{skip}}

{% if choices %}
Reply with up to {{choices}} messages, one per line, the most likely first. Each is a different next step, not the same one in other words. Fewer is fine. No quotes, numbers, list marks or explanation.
{% else %}
Reply with the message only, on one line. No quotes, list marks or explanation.
{% endif %}
