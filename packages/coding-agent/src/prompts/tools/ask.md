Ask the user to fill in one HTML form; blocks until they submit or cancel.
Read code, config and docs first; do not ask what they answer.

- `html` is one <form> of plain semantic HTML, drawn natively in the terminal. No <script>, <style>, style= or buttons: the UI adds Submit and Cancel.
- Every control needs a `name`; answers arrive as JSON `{"name": value}`. A checkbox group or <select multiple> gives an array, type="number" a number; a radio group or lone checkbox left unchecked is omitted.
- One-of: radios that share one `name`, each with its own `value`; a different name per option makes each a question of its own. Many-of: checkboxes that share a `name`. Long lists: <select>.
- Wrap each control in a <label>; group a question in a <fieldset> with a <legend>, or put it in a <p> right before the group.
- Radio and checkbox groups get an "Other" free-text answer automatically; do not add your own. Its text arrives as a value of that group.
- Preselect your recommendation with checked/selected/value: it is submitted if the user does not answer in time.
- Context the user needs to decide (findings, tradeoffs, diffs) goes inside the form: <p>, <ul>, <table>, <pre>.
- Keep it short: a few questions, 2–5 options each; follow up in a later call.
- Free input: `<input type="text|number|date|email|url">` and `<textarea>`. min/max, pattern and required only flag an answer, so answers MAY break them.
- Pictures: `<img src="…" alt="…">` (URL, data: URI, or file path from the working directory), inline <svg>, or `<pre class="mermaid">` (one statement per line), each as its own block; inside a <label> only the alt shows.
- Rapid-fire yes/no: a form that holds only `<booldeck yes="Fix" no="Ignore">` with one `<card name="n_plus_one"><p>N+1 queries in /orders</p></card>` per question; a picture or context can follow the question. Each card answers `true` or `false`; skipped cards are omitted, and the user's notes are listed apart.

```html
<form>
  <p>Sessions live in memory and are lost on restart.</p>
  <fieldset>
    <legend>Session store</legend>
    <label><input type="radio" name="store" value="sqlite" checked> SQLite: one file, no new service</label>
    <label><input type="radio" name="store" value="redis"> Redis: shared across instances, needs ops</label>
  </fieldset>
  <label>Session lifetime (days) <input type="number" name="ttl_days" value="30"></label>
</form>
```
