# Known problems

Agents look here too. Run `roamspace doctor` on the machine first. In a workspace, that is `workspace-doctor`.

| You see | What to do |
| --- | --- |
| **"too many open files"** from a dev server | The machine allows too few file watchers. `roamspace doctor` shows the command for it |
| **No screens** | The machine needs Podman, or Docker 28 or newer. Then restart the workspace |
| **No GPU or KVM, although you used `--devices`** | `roamspace start demo --devices` says what is missing. With Podman, your user needs the groups `kvm` and `render` |
| **A workspace does not start anymore** after an agent changed the system | [Start with a clean system](guide.md#what-agents-can-change). Your projects stay |
| **A package is gone after a restart** | `workspace-doctor` names it. Its source is gone, or it was installed from a file: install it again, or put that in `/state/startup.sh` |
| **T3 Code says "is reconnecting"** during a save | Use [btrfs](guide.md#shorter-saves-with-btrfs) |
| **`psql` or a Python environment breaks** after the update to 0.16.0 | The system is Ubuntu 26.04 now, with Postgres 18 and Python 3.14. [What to do](updates.md#notes-for-each-version) |

**Something else?** Ask an agent to "report this to roamspace". It writes the report and shows you the text. Only after
your yes, it opens a [public issue](https://github.com/rhernaus/roamspace/issues).
