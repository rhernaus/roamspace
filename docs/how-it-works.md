# How it works

This is what happens inside. To use roamspace, you only need the [guide](guide.md).

[Parts](#the-parts) · [The disk](#the-disk-of-a-workspace) · [Docker](#docker-beside-a-workspace) · [Ownership](#one-owner-at-a-time) · [Old saves](#restoring-and-deleting-old-saves) ·
[Moving](#moving) · [Extra machines](#extra-machines) ·
[Relay](#commands-where-only-you-can-log-in) · [Root and screens](#root-and-screens) ·
[Logins and keys](#logins-and-keys-for-agents) · [Memory](#memory) · [Limits](#limits) · [Security](#security)

## The parts

A workspace is an ordinary T3 Code server in a container, on a disk of its own. roamspace
decides which machine runs that disk, and copies it to your storage, which is always an S3 bucket: by default one that
roamspace itself runs [on your first machine](guide.md#your-own-storage), or one of a provider.

![A workspace is a container on one of your machines, with an unmodified T3 Code server and one disk that is saved and moves as a whole: threads, code, agent memory, identity and the system. Caches stay on the machine. Beside it run a Docker helper and the roamspace service, which works with your storage. Heavy commands can go to extra machines.](images/parts.svg)

| In the bucket | Encrypted |
| --- | --- |
| **Saves**, made with [restic](https://restic.net) | Yes, on your machine, with the save key |
| **Workspace images**, the last three, of about 1.6 GB each | Yes, in the same way |
| **The last commands and answers** of a `roamspace relay` session | Yes, with a secret of that session |
| **Who runs which workspace**, and from which image | No. But nobody can [choose another image](#security) there |
| **What you chose for all machines**: budgets, with what agents rented, which old saves to keep, and where messages for your phone go | Yes, with a key made from the save key |
| **Which copies there are**, where, and how each one goes. Never the key of their place | Yes, in the same way |
| **Other buckets where a workspace saves**, with their keys | Yes, with the save key and the key of your storage together |
| **In a storage that is not used anymore**: where the new one is, with its key | Yes, in the same way |
| **Machines that lend**, how busy they are, who uses them and how to reach them | Yes, in the same way |
| **What each machine says of itself**: its version, which workspaces or extra machines have a problem, what restarts soon, and how many threads hold that up | No |
| **Which version all machines have to get**, once you asked for an update | No |

**So that `roamspace status` knows all machines,** the service on each one writes that last part when it changes, and else every ten minutes. It only
has names, numbers and fixed sentences, such as "Something is wrong with its saves". Folders, messages of errors and titles of threads stay on the machine
itself. While a restart waits, it also writes when that begins or stops to wait for your answer, and not each time that an agent starts or ends. After 25
minutes without news, `status` calls a machine silent. For each machine, this costs about 4,500 small reads and 4,500 small writes in your bucket each month, and
43,000 small reads for each workspace that it has.

**So that one command updates all machines,** `roamspace update --all` writes the wanted version in the storage, once the new version runs on the
first machine. The service of each other one looks there once a minute, which is 43,000 small reads each month. Is it newer than its own? Then it gets that from the official
release, checks its checksum, and restarts itself. The storage only says which version and whether workspaces restart, and never where a program comes from. An older
version does not count. Only the workspaces restart that [need it](#the-disk-of-a-workspace).

**So that you get [a message](guide.md#a-message-on-your-phone) when a workspace is no longer saved,** the service on each machine looks at its own workspaces once a
minute, which costs no more reads than before. It keeps the address on its own disk too, for when the storage does not answer. About a machine that wrote
nothing for 45 minutes, another one tells it. Whoever tells something first writes that in the storage, so only one of them sends it. After a start or sleep, a
machine waits 45 minutes, because the others may just have to save first. So does one that just got a workspace, or took it back to an older save. Before a machine
says that all are saved again, it looks at the records of all workspaces, and only one of them says it. Each machine looks every five minutes if messages are on, and
then how the others are. That costs 9,000 small reads in your bucket each month, or 18,000 with messages on.

## The disk of a workspace

Each one is a btrfs subvolume of your user, with three folders:

| Folder | In the workspace | What is in it |
| --- | --- | --- |
| `system` | `/` | A complete Ubuntu. `roamspace create` copies it from the image, and from then on it is the workspace's own |
| `state` | `/state` | Threads, projects, the home folder, sign-ins and the memory of agents |
| `volumes` | Not there. Its Docker has it | [The volumes of Docker](#docker-beside-a-workspace) |

- **Why three?** The service reads and writes in `state`, and makes `volumes`. If those were folders in `system`, an agent could replace
  them with a link to files of your machine.
- **`/tmp`** is a folder of the machine. It is empty at each start, and in no save. Most caches are there. If the disk
  has less than 10 GB left, roamspace deletes what is old in `/tmp` and `/tmp/cache`: whole folders, and files of more than 1 MB, in which nothing was
  written for a day and that no program uses, the oldest first. The store of pnpm is in the home folder, because what `pnpm add -g` installs are links into it.
- **`/state/local`**, with [`--local`](guide.md#large-files-that-stay-on-one-machine), is a folder of the machine too, mounted over an empty one in
  `state`. So no snapshot has what is in it. The storage only says that the workspace has one. Each machine knows by itself which folder that is.
- **The programs of roamspace and T3 Code**, and these docs, are in `/opt/roamspace`. That is a folder of the machine, which its workspaces
  share and can only read. So they work whatever an agent changed.
- **What an update needs** depends on what changed:

  | Changed | A new image | A restart |
  | --- | --- | --- |
  | The scripts of roamspace, such as `away` and the one for screens, and the docs | No | No. The service puts them in the folder of the workspaces that run |
  | Tailscale, Node and other programs in the image | Yes, made in the background | No. A workspace gets them at its next start, and works with the older ones until then |
  | Something that a workspace that runs cannot do without, such as a new option of its container | Mostly not | Yes |

  Each container has a number for that last row. Is it another one than this version needs? Then the workspace has to restart, and until then it
  keeps all of its older version, also the docs. So it never gets a script that cannot work in it. An older folder goes once no container uses it.
- **What goes on running takes the newer script by itself:** the updates of a workspace within an hour, what keeps Tailscale running within a minute,
  and the service for screens as soon as no agent has one. What an agent started before goes on as it was.
- **T3 Code restarts apart from the rest.** It is a child of the script with which the container began. At the signal `SIGHUP`, that ends T3 Code and
  starts it again. The service first deletes T3 Code's `server-runtime.json`, and waits for the new one. The claim of the machine stays, because
  nothing moved.
- **Another T3 Code** then comes from another folder of the machine. The workspace can read all of those in `/run/roamspace-programs`, and a small file
  that only the service can write names the one for T3 Code. At the next start of the whole workspace, all comes from one folder again.
- **A restart that waits** for busy agents, after `roamspace update --restart` or `workspace-restart`, is a small file beside the workspace. It says whether only T3 Code restarts, and if someone asks for both, the whole workspace does.
  The service of the machine that has it does the restart. So nobody has to stay connected, and it happens only once. If you take it back, the file says so, and the service does not ask again for the same update.
- **The numbers of users** mean the same on each machine. The workspace's user is always 1000 inside, and your own user outside.
- **A save** is a snapshot, which restic then uploads while the workspace goes on. It is as if the machine had lost power at that
  moment, and databases are made for that. restic runs as the root of your containers, who can read the files of all users in them,
  and has no rights on your machine.
- **A save reads each changed file completely,** and uploads only what is new in it. While agents work, that is always the case for T3 Code's
  database, which can be larger than 1 GB. btrfs writes each change in a new place, so after some days that file is in more than 100,000
  pieces. Every six hours, after a save, roamspace puts them together again. A save then reads as much, but with far fewer reads.
- **Without agents at work, a save comes every half hour,** and not every five minutes. T3 Code always writes something, also when nobody uses it, and
  each save looks at all files of the workspace.
- **A file counts as changed** if its size, its date or its inode differs. The date of its last change of links and rights (ctime) does not count: pnpm
  changes that of many files at once.
- **The time of a save** is that of its snapshot. So work from during the upload, which can take long, is not in it.
- **A workspace from before 0.18.0** gets such a disk at its first start. roamspace makes it beside the old files, and deletes those
  only when a save has the new disk. So a stop at any moment loses nothing. Restored old saves take the same way.
- **An older roamspace refuses such a workspace,** because it cannot read its record. It never starts it empty. But if you continue
  elsewhere from the last save, a machine with an older version does not notice that, and its copy goes on. So first update or stop it.

## Docker beside a workspace

Docker runs in a second container, the helper, with the network and `/state` of the workspace.

- **Its volumes are on the workspace's disk**, so each snapshot has them. Images, layers and containers are in a Podman volume
  of the machine, which no save has.
- **Users in a container keep their numbers.** User 999 in a container is the same one in each workspace, on each machine, whatever
  number your machine gives it outside. So a Postgres finds its files as it left them. restic can read them for the same reason: it
  runs as the root of your containers.
- **Docker's list of volumes is in that folder too**, with their labels. So a new Docker on another machine knows them all, and
  Compose does as well.
- **Volumes from before 0.20.0** were in the Podman volume. The helper takes them along before Docker starts, one by one. Each is
  copied, written to the disk and given its name, and only then is the old one deleted. So a stop at any moment loses nothing.
- **T3 Code does not wait for the helper.** The service looks at it every ten seconds. If it ends again and again, the service tries less
  often, up to every five minutes.
- **An older roamspace starts such a workspace without Docker**, and leaves the volumes on the disk. It also forgets `--no-docker`.

## One owner at a time

![Machine A and machine B both want to start the workspace demo, and both saw version 7 of the ownership record. The bucket accepts the write of machine A, which makes it version 8. It refuses the one of machine B, which starts nothing.](images/owner.svg)

- **One conditional write decides.** The bucket changes the ownership record only for a machine that saw its current
  version. So two machines can never both win.
- **After you continue elsewhere, the old copy can still run** on a machine that cannot reach the bucket. It stops as
  soon as that machine sees the new owner. So continue elsewhere only if the old machine is really gone.
- **Every start needs a new claim.** Without the bucket, running work goes on, but nothing new starts.
- **A copy older than the last save is refused**, also from a restored backup. Of two copies made *after* that save, the
  first to start wins, because they look the same.
- **A copy that lost ownership is stopped, never deleted.** Its later work stays on that machine, until you [delete
  it](guide.md#make-room-on-a-machine).
- **A deletion leaves a mark.** So a machine that was away does not bring the workspace back.

After [a lost machine](what-broke.md#a-machine-is-lost), two more rules hold for the new copy:

![You continue from the last save on machine B and give the new copy an address. If machine A returns, its service sees that it lost ownership and stops the old copy, keeping its files.](images/lost-machine.svg)

- **It gets no address by itself.** The lost machine may still have the old one, and your devices could reach either
  copy.
- **It numbers its events anew.** Devices remember a position in T3 Code's event log, and cannot tell that it came from
  another copy ([pingdotgg/t3code#63536](https://github.com/pingdotgg/t3code/issues/63536)). With numbers that no other
  copy used, they load the full, correct list.

## Restoring and deleting old saves

- **An agent never reads the storage.** `workspace-restore` asks the service with a small file, as `away` does. The
  service puts the file or folder where the workspace can only read, and the command copies it from there. So nothing in
  a workspace decides where the service writes. The service deletes its copy after that, or after an hour.
- **It needs room twice** for a moment: with the files of roamspace, and on the disk of the workspace. It refuses if one of them does not
  have that, and says which.
- **`workspace-restore --missing` compares in the workspace.** The service only hands over the names in the save, in one file. The
  list leaves out what Git, SQLite and Claude Code tidy up themselves, as long as the folder or database is there: an old branch or
  journal would do harm beside the newer files.
- **A search looks at the last 1,000 saves.**
- **Your choice is one object in the storage.** Each machine looks at it every five minutes. If it cannot be read, nothing
  is deleted.
- **Only the machine that has a workspace, or had it last, deletes its old saves.** It never deletes the one that the ownership record
  names, because the next start needs it.
- **Each day, it packs at most 500 MB again.** So with many saves, it can take some days until all room is free.
- **A new setup begins with a choice.** `setup` only writes one with a new save key. So a machine that joins changes nothing, and neither
  does one that was set up before.
- **The weekly check takes no lock,** so saves go on. It never runs while this machine deletes old saves. The week decides which part of the data
  it reads, also after a move. If something is damaged, it reads the same part again each day, until that is fine.
- **Files keep their owner.** What you restore to your own machine is all yours.
- **Was a machine lost while it did this?** The next one can start the workspace at once, but its first new save can take
  half an hour. Until then, restic respects the lock of the lost machine.

### The second copy

- **It copies the encrypted files as they are,** so a copy can take the place of the storage. All is in it, except for restic's locks, what each
  machine says of itself, and messages of the moment, such as those of `roamspace relay`.
- **The copy from before stays whole until the new one is.** First it only adds files: the data, then the lists that name it, and then the
  saves. Were old saves deleted meanwhile? Then it does that workspace again.
- **A storage that lost something takes nothing from the copy.** Saves only go if their workspace was deleted, or if the storage still has
  the last one. The name of each file is the hash of what is in it, so a damaged one is refused.
- **What goes from the storage stays in the copy for a week.** So someone who has only the key of your bucket cannot make the copy delete anything before that, also not
  with a record that says that a workspace was deleted. In `gone.json`, the copy keeps since when each file is gone. Small files change at once, such as your saved logins, budgets and
  the record of a workspace. How they were before, is in `older/<date>/` for a week. Are the saves of a workspace
  made anew, with other keys? Then the copy waits a week with the new ones, because both together could not be read, and `roamspace status` says so.
- **Each copy has one machine that makes it,** and only that one has the key of its place. `settings/copies.json` in your storage says which, so that all machines can show how it goes. It is encrypted, so whoever has
  only your bucket cannot change that list. If that machine is off, no other one takes over by itself.
- **A workspace that is left out** with `--only` goes from the copy like a deleted one: after a week, first its record and then its saves.
- **A folder is served by the same small S3 server,** only while the copy runs, and with a new key each time. A machine that you removed never has that.
- **Nobody writes over a storage that is in use.** A copy says of itself what it is a copy of, and `setup` ends that when it becomes the storage.

### Another storage

![Seven steps, while the workspaces run. Machine A copies all from the old storage to the new one. It closes the old one, which then says where the new one is, encrypted. It copies the rest, says in the new one that it is in use, and uses it. Machine B looks in the old storage each minute, and goes to the new one too. Then the old one is a copy.](images/primary.svg)

- **From step 2 on, nothing changes in the old storage.** Each record there gets a mark. A start, a save, a release or a deletion at the same moment then
  fails or is copied too, because the bucket only takes a write from who saw the current record. Work goes on, and the next save comes after step 6.
- **In step 4, all machines change at once.** Before it, the switch can be undone, and nobody uses the new place. After it, it only goes forward. If the command is
  cut off, the service of that machine does one of the two.
- **Only a machine with the save key can say where the storage is.** That message is encrypted, so whoever has only the key of your old bucket cannot send your
  machines to another place.
- **To look each minute** costs 43,000 small reads a month for each machine.
- **A folder on the machine that kept the storage** takes the place, the address and the keys of the one before. So the other machines notice nothing.

**After a loss,** there are no steps 1 to 3. The copy can then be older than what runs:

- **A record names the last 20 starts before its own.** Does a machine run a workspace, and does the storage name one of those earlier starts? Then the storage is an
  older copy. The machine writes its own record again, and the next save has all work. This also goes for a workspace that was made after the copy.
- **Did you continue that workspace on another machine?** Then the record names a start that the old one does not know. So that one stops, and keeps its files.
- **The old storage can come back,** such as with its machine. The machine that made the switch tries each minute to say there where the storage is now. So who still uses the old one
  follows within some minutes. Then it is a copy.

### Another storage for one workspace

- **One storage is the main one.** It has the record of each workspace, which names the place of its saves if that is another one. So there is one place that decides who runs what, and it
  never has to agree with a second one.
- **The switch is one write of that record.** Before it, the new place gets all saves. The bucket refuses the write if the record changed meanwhile, such as with a newer save. Then that is copied too.
  A save that was busy during the switch fails, and the next one goes to the new place.
- **A machine reads the key when it needs it,** and writes it nowhere. Only the save key and the key of your storage together open that list. After `roamspace machine remove`, your storage has another
  key, so the machine that you removed cannot open the newer list, also not in a copy.
- **The machine that makes the copy copies both ways:** to that place what others save in the storage, and back what is saved in that place. So only that machine has both to do, and each workspace is in two places.
- **After a loss** of that place, the record gets the last save of the copy, and a lower count of saves. So a machine that runs the workspace sees that its own files are newer, and goes on with those.

### Going back to an older save

- **"How it is now" is an ordinary save.** The workspace stops, and only when that save is in the storage does its new disk get made. If
  something fails before the new start, the old disk goes on. The next save deletes it.
- **Only what differs is downloaded.** The new disk begins as a snapshot of the current one, and restic makes it like the save.
  If restic cannot do that, it gets the whole save in an empty folder.
- **No turn goes on by itself.** T3 Code continues a turn that a restart cut short. A save is often made during one, such as just before
  what broke the workspace. So roamspace marks the agent sessions in the restored copy as stopped.
- **The containers of Docker go,** because a newer database that starts by itself could upgrade the older volume at once.
- **It counts as a newer save.** So no other machine takes its own later copy for the newest. Events get new numbers, as after a
  lost machine.

## Moving

![Eight steps: roamspace on machine A stops the workspace, uploads the save and releases ownership, then asks machine B over SSH to start it. Machine B downloads what it does not have of the save, claims ownership and starts it.](images/move.svg)

Machine B gets the workspace image before step 2, so the workspace keeps running during that wait. Then machine A
uploads what changed, and machine B downloads the save. If machine B cannot start it, machine A tries to start it
again.

- **Was it on machine B before?** Then the new disk begins as a snapshot of the old copy there, and only what differs is downloaded, as when
  you [go back to an older save](#going-back-to-an-older-save). The old copy itself does not change. It goes with the first save after the
  return, unless it has work that is in no save.
- **restic reads all of the old copy to compare it.** So over a fast network, a return takes about as long as a first move.
- **The check before a move is quick if there is room for the whole workspace.** If not, it compares in the same way, so it asks for room only for
  what differs.

## Extra machines

### How an agent gets one

![An agent asks the roamspace service for a machine. For one of your own, roamspace writes the request in the bucket, where that machine sees it and starts an empty container. For a rented one, it first sets the price of all its hours aside in the budget, and then rents it. The agent gets an SSH key for this use only.](images/agents.svg)

- **Agents never get the provider's key.** They ask through a small file. The service checks the budget, and answers in
  a folder that the workspace can only read.
- **Two machines cannot spend the same dollar.** The budget is one object in the bucket, with the same conditional
  writes. The full price is in it before a machine is made. It becomes the real price when the provider says that the
  machine is gone.
- **Nor go over the maximum for all providers.** Each has its own object. So a rental is first written in one, and then
  all are added up. Of two at the same time, at least one sees both, and gives up before a machine is made.
- **Only you can approve more.** The service at home makes the text for the card, and looks in T3 Code's database for the
  option that you saw and chose. So the agent can say anything around it, but price, size, provider and hours are what you
  agree to. It works for one machine, once, for 12 hours, or until the service restarts. If your agent delegated the work to
  another thread, your answer counts in both, and the answer of an agent in neither. As with `relay`, [an agent that
  attacks its own workspace](#commands-where-only-you-can-log-in) could fake your answer there.
- **A machine that lends reads its list every ten seconds**, and makes its containers match. So it does not matter where
  either side stopped.
- **Its container also ends by itself**, even if the service there is down and the other machine is gone. It never comes
  back empty under the same name.

### How a rented machine starts

![Eight steps: roamspace at home makes a rental key, asks the cloud provider for a machine, and sends a start script along that allows this key. The provider makes the machine, which runs the script. It gets or builds the workspace image, starts an empty container, and reports in the bucket that it is ready, with the machine's own SSH key. roamspace gets the address and checks that key. It gives the workspace the address and the keys. Then away connects over SSH, and enters the container.](images/rented-machine.svg)

| Key | What it can do |
| --- | --- |
| **Rental key**, made at home for this rental | Run commands in the container on the rented machine, and nothing outside it. The start script only has its public part |
| **The machine's own key** | Show `away` that nothing else on the network pretends to be that machine. It is no protection against the provider, which can read the start script |
| **A link for the report** | Write this one report in the bucket, for an hour |
| **A bucket key**, on Cloudflare R2 only | Read the workspace images, for an hour. On another bucket, the machine builds the image itself |

If the machine is not ready within 30 minutes, the service at home deletes it, and tries again until it is gone. If that
is not possible, it depends on the provider what ends the machine when its hours are over:

| Provider | What ends it if your machine at home is off |
| --- | --- |
| **Boat, Google Cloud** | The provider deletes it on time |
| **AWS** | A timer on the machine shuts it down, and AWS then deletes it. The timer is the first thing that the machine sets, and nothing in the container can reach it. If its start script never runs, it stays until your machine is back |
| **Hetzner, DigitalOcean** | Nothing, until your machine is back. So agents cannot rent there |

Boat's machines have Docker already. The others start as plain Ubuntu 24.04, and install it first.

**Another provider** needs only five functions, as [`src/clouds.ts`](https://github.com/rhernaus/roamspace/blob/main/src/clouds.ts) describes: name its sizes and
prices, create a machine that runs a script, tell its address, find one by name, and delete one. If agents cannot rent
there, it also says why. [`src/hetzner.ts`](https://github.com/rhernaus/roamspace/blob/main/src/hetzner.ts) is a short example.

### How a command gets the project

[The six steps of a command](guide.md#run-commands-on-other-machines) are in the guide. Some details:

- **The commit is in no branch**, and its objects stay out of the project's repository.
- **A command joins one that still runs** only if it needs the same files and branch, and those are unchanged there.
  Otherwise it waits.
- **For what Git ignores, `--send` uses `rsync`**, because Git would compress large files for minutes and keep them
  twice. The files wait next to the copy until no other command uses it.
- **`--back` replaces a file at home** only with what the command wrote, and only if the command started with that same
  file, or without one. Otherwise the one of the command comes beside it. `away` names those, and the files that it left
  where they are.
- **The values of `--env` go over the SSH connection itself**, and not in the arguments of a program, which everyone on a
  machine can see. The Setup action of a new copy does not get them.

## Commands where only you can log in

[The steps](guide.md#run-commands-where-only-you-can-log-in) are in the guide. Nothing connects to the other
machine: the program that you start there looks in the bucket every two seconds.

| What | Who has it | What it can do |
| --- | --- | --- |
| **The code**, 10 letters, for 30 minutes | You | Open one message, together with the link. Nothing after that |
| **The link** in the line that you paste | You | Read that message, which only the code opens |
| **The program**, for 30 minutes | Your storage | Nothing without the code. The line that you paste has its checksum, so nobody can put another one there |
| **The secret** of the session | The service at home, and the program there | Encrypt and sign messages (AES-256-CBC, then HMAC-SHA256) |
| **Two links**, for 8 hours, in that message | The program there | Read the command, and write the answer. Nothing else in the bucket |
| **Your request, and the history** | The service at home | An agent cannot change them |

- **The code only starts the session.** With it, both sides prove who they are, and make the secret with a key exchange
  (ECDH, P-256). The secret itself is never sent. So whoever finds the code later, in a chat or a recording, cannot read
  a command or answer one. With an old copy of the first message, they can at most read your request, and disturb the
  session.
- **It works once.** `roamspace relay` waits for the other machine, and then closes the door behind it. If you stopped
  that command, the service does so within a minute.
- **Ten letters are enough for that**: 21 letters are used, which makes 17 trillion codes. Each try takes a million rounds
  of PBKDF2, so trying them all takes a fast graphics card decades. After 30 minutes, the code is worth nothing.
- **Someone with only the bucket or the proxy** can hold a message back, but not read, change, add or repeat one. Each
  has a number, and belongs to one session and one direction.
- **The program takes only messages of the service at home.** They have plain characters, and
  everything in them is on the screen. It stops at anything else. It only asks whether to run a command once each row of it was there. After 15 minutes, only a typed `yes` still runs one, also with Full access.
- **The first answer to a command is written down, and counts.** If a session ends without one, the agent hears that
  nobody knows whether the command ran.
- **Each answer is kept with the thread that asked.** `away --relay --wait` gives a thread only its own. This stops mix-ups, and is no
  protection: all agents of a workspace have the same rights in it.

**What runs by itself**, if the permissions are Auto:

- **Only what follows from your own words.** The service at home reads the thread from T3 Code's database, and gives the
  reviewer the last messages, also those of the thread that delegated the work to this one. Only what you typed in the
  browser or on your phone counts as yours. What agents write counts as a claim, also if they send it to the thread
  themselves.
- **Anything else needs your approval**, unless you gave Full access: if it does not fit, if that is not clear, and if the reviewer does not answer.
  Also if you refused the same command before, if you wrote something while the reviewer was busy, if the command is older
  than two minutes, and if there is no thread with words of yours, such as for an agent that you started in a terminal.
  The agent hears that at once, so that it can tell you. It does not hear why, because it could look for words that help.
- **The reviewer checks one command at a time**, also if 4 run at once, and it sees which ones have no answer yet. So one "yes" of yours does not count for two.
- **The reviewer runs in the workspace**, because the sign-in is there. It is Claude Code or Codex, and starts from a program of
  roamspace that the workspace can only read, without the commands, settings or notes of an agent. Only Codex still reads its own `AGENTS.md`, and is told
  to leave that out. But that program reads files of the system and the sign-in, and an agent that uses root to change those can change its answers.
  An agent can also change which model you chose in T3 Code.
- **This stops mistakes and agents that were misled, not one that attacks its own workspace.** The chat and the reviewer
  are in the same container as the agent. An agent that changes T3 Code's database can put words in your mouth.
- **It also trusts the machine at home.** Whoever can log in there as you, can send commands as if you asked for them.
  So if a workspace has an SSH key for the machine that runs it, choose Supervised.

## Root and screens

Agents are root in the container, and nothing on your machine:

| | |
| --- | --- |
| **Root in the container is** | An ID without any rights on your machine |
| **What it cannot do** | Mount disks or folders, load kernel modules, set the clock, reach the machine's disks |

- **It cannot mount anything**, because then it could write in the folder where the service puts its answers, and so
  choose where the service writes on your machine.
- **A filter stops what the kernel does not keep apart itself:** deleting the files of another workspace on btrfs, and
  reading keys of the machine. It also stops a workspace from making btrfs subvolumes, because a snapshot would leave those out.
- **Before each start**, the service looks if `/dev` in the disk is still a folder. If an agent put a link there, Podman would make
  files outside the disk.
- **The service never runs a program of the container with more rights** than the container has. An agent can have
  changed it.
- **With a control group of its own**, the workspace's user can run a small `systemd` beside T3 Code. Each screen is a group in it, so
  that all of it can be stopped at once, and that a program that uses too much memory ends alone.
- **T3 Code does not know about that `systemd`**, so it manages its agents as before.
- **A screen** is an X server with a password of its own, which is new for each screen.
- **All agents share one browser profile**, in `/state/browser`, which keeps the sign-ins. Only one browser can use it at a time, so
  who comes second gets a copy. Links that programs open go there too.
- **An agent's shells find its screen** by the name of its session. Claude Code and Codex start them in different ways, so a hook and
  a setting of Bash both say it.
- **OpenCode has one server with tools for all its sessions** in a folder. It says with each call which session asks, so each still
  gets a screen of its own. [A plugin](https://github.com/rhernaus/roamspace/blob/main/image/opencode.js), linked in `/etc/opencode/plugins`, gives OpenCode these tools, the note
  for agents and the news. It also says when a session stops, so that its screen begins to wait.
- **The main screen** is a page of the same service, with a password of its own. It gets the passwords of all others, so whoever has its
  address can open all of them. The names of the threads come from T3 Code's database, which the service only reads.
- **The page to watch it** has [noVNC](https://novnc.com), and comes from the same service, on port 5910. It passes
  everything on to the X server, which checks the password. While you click or type there, and for 10 seconds after, the
  agent's tools refuse to do so. For longer pauses, agents are told to look at who has control in T3 Code. This is not a
  lock: an agent can still start programs from its shell.
- **What someone copies on a screen** goes to the page at once. Without HTTPS, a browser only lets a page pass that on when you press
  something.
- **An agent's session holds a connection** to the service that made its screen. When that closes, the screen waits for the same
  session for 30 minutes, because T3 Code ends an agent that does nothing for two minutes. Meanwhile, new shells do not get
  it. Then the browser gets time to write down its sign-ins, and what the agent's shell showed on the screen ends too. Other
  agents, tmux and programs without a window there are left alone.

## Logins and keys for agents

![Seven steps: you save a login or a key, and roamspace encrypts it and keeps it in your storage. An agent asks for it. For a login, roamspace checks which website is in front in the browser, and fills it in there. For a passkey, it signs for the website. A key goes to one command only.](images/secrets.svg)

How to save and use them is in the guide, for [websites](guide.md#let-agents-sign-in-for-you) and for [commands](guide.md#give-agents-a-key-for-one-command).
Some details:

- **A saved login or key** is in one object in the storage, `secrets.json`, which is encrypted as a whole with a key made from the save key. So only your
  machines can read it. From a card, it first is in files of the workspace, which `workspace-sign-in` deletes once the login is saved.
- **Is it for more than one workspace?** Then you approve each change that an agent makes to it, because agents in the other ones go on with it.
- **A key goes to one command:** `workspace-secret` sends a new key of its own with its question, and only that opens the answer. The command gets the secret
  in a variable, or as a file in memory. In a terminal, a person sees all that it prints. For an agent, a filter hides the secret.
- **A passkey for agents** is made and used by the service. The extension hands over what the website asks, with the address that Chrome gives, and gets a
  signature back. The private key never leaves your machines. A website can only make one within five minutes after you approved that.
- **To sign in with a password,** the service asks a small extension in the browser on that screen which site is in front. The agent does not say that. If the login is
  for that site, the extension gets it on its standard input, looks once more if the page is still the same, and fills it in. Codes are made on the machine.
- **The extension comes at the first sign-in,** with a policy of Chrome in `/etc/opt/chrome`, also in a browser that is open. Chrome then says that it is
  managed by your organization, and does not offer to keep passwords itself: each program in the workspace could read those. It talks over a
  socket, because Tailscale would pass on a port.

## Memory

- **One limit for all.** The containers of roamspace on a machine are in one group of `systemd`, `roamspace.slice`, with 90% of the memory.
  With a limit for each workspace, two of them could still fill the machine.
- **At the limit, a program ends, and not its container.** Sometimes a second one goes with it, because it takes a moment until the memory
  of the first is free. T3 Code gives its agents, and all that they start, a higher score for that
  than it has itself. The Docker of a workspace gets the same one, and a container that the machine lends a higher one. So those go first.
- **A machine that lends counts what is really free**, and not what the containers that it lends already may still take: most use far
  less than that. So two very large builds at the same moment can fill the memory, and then one of them ends.
- **Another limit?** `systemctl --user edit roamspace.slice`, with `MemoryMax=` under `[Slice]`. roamspace leaves that alone.

## Limits

- **The last moments before a crash.** A message sent then can be missing or, after a takeover, run twice. What an agent
  did outside the workspace cannot be undone.
- **One person.** There are no users or permissions between machines.
- **Equal hostnames.** Two machines with the same name can break each other's uploads. roamspace refuses a duplicate
  only among machines added from the same one.

## Security

| Who | Can | Cannot |
| --- | --- | --- |
| **A machine that you add** | Read, change and delete every workspace: it has the bucket's keys and the save key | Nothing is out of its reach |
| **An agent in a workspace** | Sign in with the logins that you saved for it, and use those accounts. Read the keys that you saved for its commands. Use its agent sign-in, the network, and machines that lend. Get files of its own workspace back from saves. Send any project of the workspace to a provider, if you rented a machine or gave it a budget | Get the bucket's keys, the save key, the provider's key, or, once it is saved, what codes are made from |
| **A container on a machine that lends** | Run any command, and use that machine's network | See that machine's own files, or reach other containers directly |
| **A rented machine and its provider** | See the projects sent there, with their Git history, and what commands print | Open your saves, or get your sign-ins |
| **An agent, with `roamspace relay`** | Ask for commands on the machine where you started it. They have all the rights of your account there. [What you asked for can run by itself](#commands-where-only-you-can-log-in), if you chose that | Run anything else without your approval, or see output that you keep |
| **Someone with only your bucket**, such as its provider, or who found its key | See what is not encrypted [in the table above](#the-parts), and delete, hold back or put back an older version of anything there. [A copy](#the-second-copy) still has it for a week | Open your saves, logins and keys, choose what a workspace or a machine that lends starts, change your budgets and other choices, or get a project that goes to one of your machines |
| **A device on your tailnet** | Reach every port in a workspace that is on Tailscale, such as T3 Code, a dev server or a screen | Use T3 Code before you pair it, or see a screen without its password. With `connect --ssh`, the rules of your tailnet say who can log in, and that person is root there |

**Keep in mind:**

- **An agent can be misled** by something that it reads. It can then do everything in its row above.
- **The code of `roamspace relay` is a key until you typed it.** Whoever has it and the link before you do, can take your
  place for that session.
- **Whoever can write in your bucket cannot choose the image of a workspace.** A record only names a release of T3 Code, which comes from its official page, or an
  image of your own with a code that only someone with the save key can make. Without the right code, the workspace does not start, and roamspace tells you.
- **An agent cannot stop the service with its threads.** The service reads T3 Code's database in a separate process. If that takes more than a minute, it ends that
  one, and only that workspace is not saved.
- **An agent outside a workspace**, on the machine itself, can read all keys there, like any program of yours.
- **Do not keep secrets in tracked files.** `away` leaves out what Git ignores, and new files with names such as `.env`
  or `*.pem`. It does not look at contents.
- **Only files named with `--back` are written at home.** Files that can start programs or hold secrets, such as
  `.husky` or `.env`, must be named themselves. Git's own files never come back, and nothing does from a command that
  was cut off.
- **Saves contain sign-ins and secrets:** every file but those in `/tmp` and `/state/local`. That includes the sign-ins of agents and
  `gh`, T3 Code's keys, the workspace's Tailscale key, and what you typed on a card for a secret. They stay in old saves
  until [those are deleted](guide.md#delete-old-saves).
- **Each container on a machine that lends opens one SSH port**, by default on the Tailscale address, for one key.
  Docker opens that port past `ufw`, so be careful with `--address` on a machine that is reachable from the internet.
- **Agents are root in their container**, and can ask almost anything of the kernel. A bug in the kernel is easier to reach from
  there than from an ordinary container. That root has no rights outside, because workspaces only run with rootless Podman.
- **The Docker helper is less locked down:** the same wide filter for system calls, no AppArmor profile, and the two capabilities that
  map users. It is not privileged, and sees only the workspace's `/state`, `/state/local`, `/tmp`, Docker's own files and the network. But a bug in the kernel is easier
  to reach from there. Without Docker, with `--no-docker`, a workspace has no helper.
- **With `--devices`**, agents reach KVM and the driver of the GPU in the machine's kernel, and so do bugs in those. The
  device that controls the monitors stays out, unless NVIDIA's description of its GPU includes it.
- **Browsers use their own sandbox.** On a machine where that does not work, they start without it.

## Diagrams

`python3 scripts/diagrams.py` draws them.
