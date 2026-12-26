# Bring a large project along

This copies a folder with many Git repositories, worktrees or unpushed work into a workspace, from a Mac or a Linux
machine. For one repository whose work is all pushed, [clone it](guide.md#bring-projects-and-threads-along) instead.

A copy also has what a clone leaves behind: uncommitted files, stashes, branches that you never pushed, and commits that
only Git's own log still knows. But Git has the full path of each worktree in its files, so step 4 is needed.

The examples copy `~/Projects/my-project` to the workspace `demo`, which runs on `my-server`.

## 1. Prepare

- **Stop what writes in the folder:** agents, editors and dev servers.
- **Look for worktrees elsewhere.** Only what is in the folder comes along. `git worktree list` in a repository shows
  them all, also those of T3 Code in `~/.t3/worktrees`. Commit the work in those first: the commits are in the repository.
- **Choose a new folder.** Does the workspace have this project already? Then copy to another folder, such as
  `/state/workspaces/from-mac`, and compare the two with `diff -rq`. So nothing newer is overwritten.

## 2. Copy

On your old machine:

```sh
cd ~/Projects
tar -c --exclude .DS_Store --exclude node_modules --exclude .venv my-project |
  ssh my-server '~/.local/bin/roamspace exec demo -- tar -x -C /state/workspaces --delay-directory-restore'
```

- **On a Mac,** add `--no-xattrs --no-mac-metadata` after `tar -c`. Otherwise you get a `._` file next to many files.
- **Leave out what you can make again**, with more `--exclude`. Programs in `node_modules` and `.venv` are for your old
  machine, and would not work.
- **`--delay-directory-restore`** is for read-only folders. Without it, their files are missing.
- **It broke off?** Delete the new folder in the workspace and start again.

## 3. Compare

Do this before step 4, which changes some files. On your old machine:

```sh
cat > /tmp/sums.sh <<'EOF'
cd "$1" && find my-project \( -name node_modules -o -name .venv \) -prune -o -type f ! -name .DS_Store -print0 |
  xargs -0 $2 | LC_ALL=C sort
EOF
sh /tmp/sums.sh ~/Projects 'shasum -a 256' > /tmp/here.txt
ssh my-server '~/.local/bin/roamspace exec demo -- sh -s /state/workspaces sha256sum' < /tmp/sums.sh > /tmp/there.txt
wc -l /tmp/here.txt /tmp/there.txt
diff /tmp/here.txt /tmp/there.txt && echo "All files are the same."
```

If you left out more in step 2, leave it out here too.

## 4. Repair the paths

In a T3 Code terminal of the workspace. Put your own folder in the first line:

```sh
old=/Users/me/Projects/my-project new=/state/workspaces/my-project
cd "$new"
# Worktrees, and repositories that borrow from another one
find . -type f \( -name .git -o -path '*/worktrees/*/gitdir' -o -path '*/objects/info/alternates' \) -print0 |
  xargs -0 -r sed -i "s|^\(gitdir: \)\{0,1\}$old/|\1$new/|"
# Only for a Mac: these settings are wrong on Linux
find . -type f -name config \( -path '*/.git/*' -o -path '*.git/config' \) -print0 |
  xargs -0 -r sed -i -E '/^[[:space:]]*(ignorecase|precomposeunicode) = true$/d'
```

Then look for what is still wrong:

```sh
# Repositories and worktrees that Git cannot read
find . -name .git -prune -print0 | while IFS= read -r -d '' git; do
  git -C "${git%/.git}" status --short > /dev/null 2>&1 || echo "$git"
done
# Links to the old folder
find . -type l -lname "$old*"
```

No output means that all is well. Is a worktree on the first list? Look at the path in its `.git` file. Either its
repository is outside the folder, or Git wrote the old path in another way. Then run the first part again with that path
as `old`.

## 5. The agents' memory

Claude Code keeps its memory of a project in a folder that is named after the path, with a `-` for each character that is
not a letter or a digit. So it has another name in the workspace. On your old machine:

```sh
cd ~/.claude/projects/-Users-me-Projects-my-project
tar -c --no-xattrs --no-mac-metadata memory | ssh my-server '~/.local/bin/roamspace exec demo -- tar -x --skip-old-files --one-top-level=/state/claude/projects/-state-workspaces-my-project'
```

On Linux, leave out the two `--no-…` options. Each repository in the folder can have its own memory. To see them, run `ls -d ~/.claude/projects/*/memory`.

## 6. Finish

1. Install the packages of the project again, such as with `pnpm install`. The workspace has Python 3.11. For a newer one,
   run `uv python install 3.13`.
2. Add each project that you want to see in T3 Code: `t3 project add /state/workspaces/my-project`.
3. On `my-server`, run `roamspace save demo --now`. It waits for a save that has all of the copy. The first one can take
   long.

Keep the old folder until you have worked in the new one for a while.
