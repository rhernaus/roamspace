# Known problems

Agents look here too. Run `roamspace doctor` on the machine first. In a workspace, that is `workspace-doctor`.

| You see | What to do |
| --- | --- |
| **"too many open files"** from a dev server | The machine allows too few file watchers. `roamspace doctor` shows the command for it |
| **"workspaces need Podman"**, or a disk with btrfs | Since 0.18.0, they do. [What to do](updates.md#to-0180) |
| **"Podman uses runc here"** | `sudo apt-get install crun`. Docker brings its own `runc` along, and Podman then takes that |
| **"Docker does not work in it"** in `roamspace list` | The workspace works without. The text says what the machine misses, and [the guide](guide.md#docker-in-a-workspace) what to do |
| **"Its saves in the storage are damaged"** in `roamspace list` | The workspace itself works. Leave it on its machine, and [make new saves](guide.md#damaged-saves) |
| **No GPU or KVM, although you used `--devices`** | `roamspace start demo --devices` says what is missing. With Podman, your user needs the groups `kvm` and `render` |
| **A workspace does not start anymore** after an agent changed the system | [Take it back to a save](guide.md#go-back-to-an-older-save) of before that. It is first saved as it is now |
| **`psql` or a Python environment breaks** after an update from before 0.17.0 | The system is Ubuntu 26.04 now, with Postgres 18 and Python 3.14. [What to do](updates.md#notes-for-each-version) |

**Something else?** Ask an agent to "report this to roamspace". It writes the report and shows you the text. Only after
your yes, it opens a [public issue](https://github.com/rhernaus/roamspace/issues), with `gh issue create -R rhernaus/roamspace`. Names, addresses
and code stay out of it.
