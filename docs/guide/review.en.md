# Review and commit

[Documentation](../README.en.md) · [简体中文](review.md)

Go from reading a change to opening a pull request without leaving the conversation.

## Read the changes

The **Changes** tab on the right shows the diff of each turn and of the working tree, with line numbers and syntax highlighting. The change card at the end of a reply opens its files directly. The **Files** tab is the working directory's file tree, with previews for code, Markdown, images, and PDF.

Select a file row to preview it. Filter by name or path, then use the up and down arrow keys or the arrows in the preview header to move between files. **Expand preview** hides the list and keeps your place when you return. Filtering only affects browsing. The commit form controls which files to commit.

Changes shows new images, compares available versions of modified images and shows the old version of deleted images. The preview limit is 8 MB per image. Snapshots use only the corresponding Git objects. A missing or ambiguous version is marked unavailable. For a file still in the workspace, select the folder icon to open it in **Files**.

## Browse Git history

Open **Git Graph** in the right Inspector. Select a color in the legend to highlight its branch or lane. Scroll down to load earlier commits. Search covers the loaded rows. Select a commit to inspect parents, changed files and patches. Merge commits list all parents and show changes against the first. Browsing history leaves the checkout and index untouched.

Select **Refresh** at the top right to fetch branches from `origin` and reload the graph. Refresh leaves local branches, files, the index and old remote-tracking refs in place. Local history remains available offline.

If `origin` points to GitHub.com and you are signed in with `gh`, PR numbers and states appear beside each PR’s head and merge commits. Search loaded rows by number (such as `#323`) or title. Select a commit, then the PR title to open it on GitHub. Each lookup covers the 100 most recently updated open PRs (including drafts), 50 merged PRs and 50 PRs closed without merging.

## Comment

1. Click a line in the diff, or move with the arrow keys and press Enter or C.
2. Write a note and add it. Notes can span several files.
3. Select **Send to agent** to send them all as one message.

Notes are kept per repository and branch, and are marked when their line changes later.

## Undo

| Scope | Action |
| --- | --- |
| One hunk | **Revert hunk** |
| One file | In the current workspace, select the red revert icon at the end of the file row and confirm |
| Everything in the last turn | **Undo last turn** |

## Commit, push, and open a pull request

Write a message under **Changes** and commit. By default only the files this task changed are committed. You can also commit every change in the working tree, or turn on **Push after commit**.

**Pull request** opens one for the current branch through the [GitHub CLI](https://cli.github.com), then shows its status and checks here. Sign in with `gh auth login` first.

Cleo fetches `origin` after creating the PR. A successful GitHub tool or `gh pr create` call in a conversation also triggers a fetch when it returns a PR link for this repository. When you open Git Graph, Cleo checks your open PRs and fetches missing or outdated branches from the same repository. If syncing fails, refresh the graph to retry. The PR already exists.

## Work in a separate worktree

Choose **New worktree** when you create a task. Cleo creates the branch `cleo/<name>` from the current HEAD, with its directory under `.cleo/worktrees/` in the repository, so several tasks can change one repository at the same time. Remove the worktree from the sidebar when you are done; the branch stays.

## Switch worktrees or branches

Select the folder and branch in the conversation header to search the repository's worktrees and available local branches. A branch in use elsewhere appears under its worktree. The header updates when the assistant or a terminal switches branches.

Switching branches affects all tasks in that checkout. Wait until they finish before switching. You can also ask the main assistant to move the conversation to another existing worktree after a successful reply. Moving the conversation leaves file changes in the original directory and clears undo for the last turn.

## Pull requests and issues

The bottom of the sidebar opens lists for the project's GitHub repository, read through the GitHub CLI.

- **Pull requests** are grouped by what comes next: needs your review, needs your action, ready to merge, waiting for review.
- **Issues** can be filtered by state and label, and sorted by last update, creation time, or number of comments.

Select an item and then **New task**: Cleo prepares the first message in the matching project. An issue shows the conversations started from it and the pull requests that close it. Each list shows up to 100 open items and the 50 most recently updated merged or closed ones; the rest are on GitHub.
