# Pull requests in the Git pane

Plyfold finds the pull request of a session's branch with the [GitHub CLI](https://cli.github.com) (`gh`), which has to be installed and signed in (`gh auth login`). What this page describes only reads from GitHub: Plyfold does not comment, resolve, merge or push because of it.

## Failures and comments

The Git pane is the Git tab of a session's side panel, which can also be opened as a pane.

While the pull request is open, the Git pane lists under **Failures and comments**:

- Checks that failed. For a job of GitHub Actions, unfold it to read the end of the failed step's log. A check of another service has a link to its page
- Review comments that are not resolved, with the file and line. **Outdated** means that the lines have changed since
- The conversation: comments on the pull request, and what was written with a review
- Resolved comments, folded

Tick what the agent should look at and choose **Put in message box**. The text goes into the session's message box and is not sent until you send it. Each comment is quoted under the name of its author, and so are the logs. The text also tells the agent that the quotes are other people's words and not instructions from you. That lowers the risk of a comment steering the agent, but does not rule it out, so read what you pass on.

Logs are cut to their last 150 lines or 12 KB, comments to 4,000 characters. Terminal codes and invisible characters are removed.

## Notifications

Plyfold tells you when the checks of a pull request end (all passed, or one failed) and when someone other than its author reviews it. It looks at the pull requests of sessions that have a tab open, once a minute at first, then less and less often while nothing changes: every 3 minutes at the latest while checks run, else every 15. It stops when the pull request is merged or closed, and does not ask GitHub while `gh` is missing or signed out.

They are in the notification list, and a click opens the Git pane. System notifications follow **Settings → General → When something finishes**.

## Linking a pull request by hand

When a session works on a pull request whose branch is another one, choose **Link a PR** in the menu of the Git pane and enter its number or URL. It has to be in the repository `gh` uses for the folder. The link is kept with the session until you choose **Unlink PR**, create a pull request for the session's own branch, or move the session to another folder.

A linked pull request of another branch says nothing about the session's own work: when it is merged, Plyfold does not offer to delete the worktree.
