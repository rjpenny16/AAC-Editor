# Test build check for 2.4.0 (about 30 minutes)

Automated tests use a simulated TD Snap and Grid 3. This short check is what shows the fixes work with the real apps. It is a cut-down version of [T3-1](T3-1-DISCOVERY-SESSION.md) and does not replace it.

Use **disposable content only**. Never use a client's page set.

## Before you start (5 minutes)

1. Install the test build. Its file name contains `2.4.0rc1`. Windows warns that it is not signed; choose **More info**, then **Run anyway**. It replaces an installed 2.3.0.
2. In TD Snap, make a user called `T3 Test` with a stock page set. Do not sign it in to a sync account. Make a page called `T3 Page` with some empty spaces, and add two buttons to it: `one` and `two`.
3. In AAC Editor, choose **What AAC Editor saves** at the bottom and tick **Record each step of every edit in the activity log**.

For each step below, write **OK** or what happened instead. If AAC Editor shows a reference code, write it down.

## TD Snap (15 minutes)

| # | Do this | It should |
|---|---|---|
| 1 | Connect, open `T3 Page`, add `apple` and `pear`, apply | Say Done. Both buttons are in TD Snap |
| 2 | Change `apple` to `red apple` and give it a spoken message, apply | Say Done. The new label stays (older versions could undo it) |
| 3 | Move `one` to an empty space, apply | Say Done |
| 4 | Swap `one` and `two`, apply | Say Done. They have traded places |
| 5 | Remove `pear`, apply | Say Done |
| 6 | Choose **Undo my last change**, apply | Bring `pear` back and change nothing else |
| 7 | Add `cover`. As soon as you press Apply, click on Notepad so it covers TD Snap | Either finish, or stop and say so. `red apple`, `one` and `two` are still there, and nothing is typed into Notepad |
| 8 | Add `close`. As soon as you press Apply, press the X on AAC Editor's window | Stay open and say an edit is running. It must not freeze |
| 9 | Plan `later` but do not apply it. Press the X | Ask before closing. Choose Cancel; `later` is still there |
| 10 | Plan a removal of `two`, open a different page, then come back to `T3 Page` | Still show `two` marked for removal |

## Grid 3 (5 minutes, skip if you do not use it)

| # | Do this | It should |
|---|---|---|
| 11 | On a disposable grid, swap two cells, apply | Say Done. Both cells are there, in each other's place |
| 12 | Choose **Undo my last change**, apply | Put them back |

## Suggestions (5 minutes)

| # | Do this | It should |
|---|---|---|
| 13 | Open **Suggest words with AI**, set it up if asked, and ask for snacks | Show words. If it cannot, it says why, and the app stays open |
| 14 | Ask again straight away, twice | Answer the last request |

## Finish

1. Choose **Copy a support report** at the bottom and paste it into a file. It holds codes and timings, not your words.
2. Untick the activity log setting, and delete the `T3 Test` user.
3. Send the report, your notes, and your Windows, TD Snap and Grid 3 versions.

If step 2, 4, 7, 8, 11 or 13 is not OK, 2.4.0 is not released until it is fixed.
