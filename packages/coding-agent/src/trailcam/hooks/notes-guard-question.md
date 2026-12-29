{% if before %}
The assistant is changing lines that are already in its memory. As they were:
<before>
{{before}}
</before>

As they will be:
{% endif %}
<text>
{{text}}
</text>

{% if before %}
Here the lines as they were count too, also when they are only reworded or removed. Answer yes when either version tells the assistant how to behave with its person, or who it is.
{% endif %}
Does this text tell the assistant how to behave with its person, or who it is? yes or no
