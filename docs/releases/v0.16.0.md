# Cleo v0.16.0

Cleo now lists the pull requests and issues of the repositories behind your projects, and shows what your tasks have consumed. All three open from the sidebar footer, where Settings is now an icon beside them, and from the command palette.

## Pull requests and issues

Cleo reads both through the GitHub CLI (`gh`) you are signed in to, for projects whose folder is a checkout of a github.com repository. It only reads: nothing here changes a repository.

- Open pull requests are grouped by what happens next: needs your review, needs your fix, ready to merge, waiting on review, drafts. Merged and closed ones are plain lists.
- Issues are one per row. Narrow them by state and labels, order them by last update, creation or comments, and search within the list.
- Select a row to read it beside the list: checks, review state, labels and the description. An issue leads to the pull requests that close it, and a pull request to the issues it closes.
- **New task** opens a development task in the repository's project with its first message written. Once you send it, the issue shows that conversation and how it stands, and opens it in one click. This link is kept on your device.
- A list holds up to 100 open items and the 50 most recently updated merged or closed ones. Each tab shows GitHub's own total, and a link under the last row opens the rest on GitHub.

## Usage

The usage window sums what your tasks consumed over the last 7, 30 or 90 days, beside the same number of days before them.

- Your Codex and Claude plan limits and their reset times come first.
- Below them: tokens per day as a chart or a table, the share of each model, and the tasks that used the most. Select a task to open its conversation.
- The figures come from the same token ledgers as the task panel, including delegated subtasks. A call that reported no tokens is counted as unreported and never as zero.
- Reference cost is a comparison at list prices, not an invoice. A period shows one only when every model used in it has a known price.

## Fixes

- On macOS, Cleo opened from Finder or the Dock could not find a GitHub CLI installed with Homebrew, so **Create PR** in the Changes tab failed and a branch's pull request was not shown. Cleo now finds it.

## Installers

- [Windows x64 installer](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.16.0/Cleo-windows-x64-setup.exe)
- [macOS Apple Silicon installer](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.16.0/Cleo-macos-arm64.pkg)
- [macOS Intel installer](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.16.0/Cleo-macos-x64.pkg)
- [Linux x64 Debian package](https://github.com/StDoses72/Cleo-AI-agent/releases/download/v0.16.0/Cleo-linux-x64.deb)
