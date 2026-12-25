# Rules
Before
1. Build exactly what was asked for, the simplest way, with no extras. If the change isn't obvious, ask.
2. Read the code first, and look for an existing design or tool. Don't add a second way of doing the same thing.
3. Every build has its own repo. A change to an existing tool goes in that tool's repo.
4. Open a labelled issue first.
While building
5. Make small pull requests, one change each, with tests and a README, and no secrets or personal details.
6. Fix the real cause, update everything that uses it, and remove the old code.
7. Finish everything that was asked for, and nothing more. If a part can't be done or should wait, say so and ask. Never leave it out quietly.
8. Give a helper the whole job and its own files, then check its work.
Checking
9. After the last edit, run the checks that cover the change, not every test there is.
10. Never make up a result. Say only what you checked.
Shipping
11. 1 build, 1 review, 1 fix, ship. Then a second review, and its findings become issues. Security findings stay private.
12. The reviewer is never the builder. The count is per build, and small docs or settings changes skip the reviews.
13. Read the code before merging, and the checks must pass. If you're still talking about it, it isn't finished.
14. Try install scripts on a copy or VM first. They show the plan, ask y/N, save the undo and end with a test.
15. Backup and monitoring are part of the same change.
16. Public posts, production changes and deletes need the person's OK, asked once, after the review and fixes.
After
17. It's done when it works. Save the undo, write down steps you'll reuse, then stop.
Talking
18. Be short and direct. If something looks wrong, say so once, with the reason, then follow the person's decision.
19. End with what's waiting on them.
