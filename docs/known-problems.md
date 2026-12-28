# Known problems

Search here for the text that you see. Most messages say what to do themselves. These need more. First run `roamspace doctor` on the
machine, or `workspace-doctor` in the workspace.

| You see | What to do |
| --- | --- |
| **"too many open files"** | A dev server needs more file watchers than the machine allows. `roamspace doctor` shows the command for it |
| **"Cannot reach the storage of your workspaces"**, or **"The storage cannot be reached"** | Work goes on, and saves wait. Does one of your machines keep [the storage](guide.md#your-own-storage)? Then that one has to be on, with Tailscale on both. `roamspace doctor` there says what is wrong. Is that machine or the storage gone for good? [What broke?](what-broke.md) |
| **"The storage refuses this machine's credentials"** | The storage got new keys while this machine was off, by `roamspace machine remove`. Run `roamspace machine add` for this machine on the one that keeps the storage. With [an S3 bucket](guide.md#an-s3-bucket-instead), run `roamspace setup --storage bucket.json` here, with the new key |
| **"No newer save is done yet"**, or **"has taken more than 15 minutes"** | Normal for a first save, and after you added a lot: it goes on by itself. If it stays, `journalctl --user -u roamspace` on the machine says why |
| **"it stopped during startup"**, or **"T3 Code inside it was not ready in time"** | Did an agent change the system? [Take the workspace back to a save](guide.md#go-back-to-an-older-save) of before that. It is first saved as it is now |
| **"Could not use this machine's workspace files"**, with `PermissionDenied` | After a restart of the machine, [the disk of the workspaces](guide.md#a-disk-with-btrfs) is not mounted. Run `sudo mount ~/.roamspace/workspaces` |
| **"nothing was heard of it for … minutes"** in `away --status` | The machine that lends is off, or its service stopped. Run `roamspace doctor` there |
| **"A thread without full access cannot"** | Choose **Full access** for the thread in T3 Code. Agents need it for other machines and for saves |
| **"KVM is not there"**, or **"A GPU is not there"**, although you used `--devices` | `roamspace start demo --devices` says what [the machine misses](guide.md#gpu-and-virtual-machines) |
| **"Docker does not work in"** a workspace | The rest of it works. The text behind it says what the machine misses, and [the guide](guide.md#docker-in-a-workspace) what to do |

**Something else?** Ask an agent to "report this to roamspace". It writes the report and shows you the text. Only after
your yes, it opens a [public issue](https://github.com/rhernaus/roamspace/issues), with `gh issue create -R rhernaus/roamspace`. Names, addresses
and code stay out of it. It uses the headings of [the form](https://github.com/rhernaus/roamspace/issues/new?template=problem.yml): What happened,
What you expected, How to make it happen again, Versions, Checks and logs, Screenshots.
Pictures you drag in yourself, on the website.

**A security problem?** Never in a public issue: [report it privately](https://github.com/rhernaus/roamspace/security/advisories/new).
