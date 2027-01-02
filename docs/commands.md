# All commands

`--help` behind a command shows all its options. In the examples, `demo` is a workspace and `my-server` a machine.

## On your machines

You run `roamspace` on a machine itself. Only `roamspace status` and `roamspace update --all` also work in a workspace.

| Command | What it does | On which machine |
| --- | --- | --- |
| `roamspace setup` | [Sets roamspace up](guide.md#set-up-the-first-machine), or makes [the disk](guide.md#a-disk-with-btrfs) with `--disk` | The first one. For `--disk`, each one with workspaces |
| `roamspace doctor` | [Checks the machine](guide.md#check-your-machines) and its workspaces, or says what is missing for `setup` | The one to check |
| `roamspace status`, or `roamspace list` | [Shows in one look if all is well](guide.md#check-your-machines) | Any. It knows about all of them |
| `roamspace notify <address>` | [Sends a message to your phone](guide.md#a-message-on-your-phone) when a workspace is no longer saved | Any, once for all of them |
| `roamspace update --all` | [Updates roamspace](updates.md) on all your machines, and with `--restart` the workspaces too. Without `--all`, only on this one | Any |
| `roamspace create demo` | [Makes a workspace](guide.md#set-up-the-first-machine) | The one that will run it |
| `roamspace connect demo` | [Gives it an address](guide.md#reach-a-workspace) for your devices | The one that has it |
| `roamspace start demo` | Starts it, [gives it another T3 Code](updates.md#t3-code-in-a-workspace), [changes its settings](guide.md#docker-in-a-workspace), [gives it a folder for large files](guide.md#large-files-that-stay-on-one-machine), or [takes it back to an older save](guide.md#go-back-to-an-older-save) | The one that has it, or will run it |
| `roamspace restart demo` | [Stops it and starts it again](updates.md#restart-while-an-agent-is-busy), or takes back a restart that waits, with `--cancel` | Any that reaches the one that has it |
| `roamspace move demo my-server` | [Moves it](guide.md#add-a-machine-move-a-workspace) | Any that reaches both |
| `roamspace release demo` | [Saves and stops it](guide.md#add-a-machine-move-a-workspace), so that any machine can start it | The one that has it |
| `roamspace save demo` | [Saves it now](guide.md#saves) | Any that reaches the one that has it |
| `roamspace restore demo` | [Gets a file or folder from a save](guide.md#get-a-file-or-folder-back), or shows the saves | Any |
| `roamspace thin` | [Chooses which old saves stay](guide.md#delete-old-saves), for all workspaces | Any |
| `roamspace delete demo` | [Deletes it](guide.md#delete) with all its saves, or only [old copies](guide.md#make-room-on-a-machine) | The one that has it, or has the old copy |
| `roamspace exec demo -- ls` | [Runs a command in it](guide.md#bring-projects-and-threads-along) | The one that has it |
| `roamspace screens demo` | [Shows the addresses of its screens](guide.md#screens-for-agents) | The one that has it |
| `roamspace relay demo "Find out why the disk is full"` | [Lets its agents ask for commands](guide.md#run-commands-where-only-you-can-log-in) where only you can log in | The one that has it |
| `roamspace burst demo --on my-server` | [Gives it an extra machine](guide.md#rent-a-machine), your own or a rented one | Any that reaches the one that has it |
| `roamspace machine add my-server` | [Adds a machine](guide.md#add-a-machine-move-a-workspace) | One that is set up. Always the same one is easiest |
| `roamspace machine list` | [Shows your machines](guide.md#check-your-machines) and what they can do | Any |
| `roamspace machine lend` | [Lets your other machines use this one](guide.md#lend-your-own-machines) | The one that lends |
| `roamspace machine remove my-server` | [Takes its access to your saves away](what-broke.md#a-machine-is-stolen-or-sold) | The one that keeps the storage. With an S3 bucket, any |
| `roamspace storage` | [Shows where your saves are](guide.md#a-second-copy), and all copies | Any |
| `roamspace storage add nas --to <folder>` | [Keeps a copy](guide.md#a-second-copy) at one more place, each night | The one that has to make it, such as the one with the disk |
| `roamspace storage copy nas` | [Makes it now](guide.md#a-second-copy), or changes what is in it and when | The one that makes it |
| `roamspace storage remove nas` | [Ends it](guide.md#a-second-copy), and leaves the files | The one that makes it |
| `roamspace storage primary nas` | [Makes this copy the storage](guide.md#move-the-storage), or with names behind it, [only for those workspaces](guide.md#another-storage-for-one-workspace). Also [after a loss](guide.md#use-the-second-copy) with `--lost` | The one that makes the copy |
| `roamspace secret add shop --site shop.example --for demo` | [Saves a login](guide.md#let-agents-sign-in-for-you), so that agents sign in without you, or [a key](guide.md#give-agents-a-key-for-one-command) for their commands | Any, once for all of them |
| `roamspace secret list` | [Shows what is saved](guide.md#let-agents-sign-in-for-you), without passwords and keys | Any |
| `roamspace secret change shop` | [Changes one](guide.md#let-agents-sign-in-for-you) | Any |
| `roamspace secret remove shop` | [Forgets one](guide.md#let-agents-sign-in-for-you) | Any |
| `roamspace cloud add boat` | [Adds a cloud provider](guide.md#rent-a-machine) | Each one that may rent |
| `roamspace cloud budget` | [Says what agents may rent](guide.md#rent-a-machine), or shows it | One that may rent |
| `roamspace run` | [Keeps the workspaces running and saved](guide.md#check-your-machines) | None: the service runs it |

## In a workspace

Agents use these by themselves. You can too, in a T3 Code terminal of the workspace. `roamspace status` and `roamspace update --all` of the table above work there too.

| Command | What it does |
| --- | --- |
| `workspace-sign-in` | [Fills in a saved login](guide.md#let-agents-sign-in-for-you) on the screen of the agent, or saves one from a card |
| `workspace-secret stripe -- stripe customers list` | [Gives a saved key](guide.md#give-agents-a-key-for-one-command) to one command, or saves one from a card |
| `away pnpm test` | [Runs a command on another machine](guide.md#run-commands-on-other-machines) |
| `workspace-restore notes.md` | [Puts a file or folder back](guide.md#get-a-file-or-folder-back) from a save |
| `workspace-save` | [Makes a save now](guide.md#get-a-file-or-folder-back) |
| `workspace-restart` | [Restarts T3 Code](updates.md#what-restarts) once no agent is busy, or with `--all` the whole workspace. With `--cancel`, it [takes that back](updates.md#restart-while-an-agent-is-busy) |
| `workspace-doctor` | [Checks the workspace](guide.md#check-your-machines) |
