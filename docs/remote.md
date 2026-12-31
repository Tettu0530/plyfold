# Plyfold Remote (beta)

Follow and operate your Plyfold sessions from your phone, or from Plyfold on another of your computers. Plyfold on your computer serves a small web app, and your phone opens it over your own private network. Two computers talk to each other over the same network ([Computer to computer](#computer-to-computer)). There is no account and no server run by Plyfold's makers: agents, code, keys and history stay on your computer.

Remote is off until you turn it on.

## What you need

- Plyfold running on the computer, and the computer awake. Plyfold does not keep it from sleeping.
- [Tailscale](https://tailscale.com) on the computer and on the phone, signed in with the same account. It connects the two and provides the HTTPS address that notifications need. MagicDNS and HTTPS certificates must be enabled for your tailnet.
- On iPhone and iPad, the page added to the Home Screen. Notifications only work from there.

## Set up

1. On the computer, open Plyfold Remote from the icons at the left edge and turn Remote on. Plyfold has Tailscale pass your own devices on to it (`tailscale serve`), and does so by itself from then on whenever Plyfold starts. **This computer** lists the steps and shows which one still needs you.

   The first time, Tailscale may ask you to allow this for your tailnet: choose **Allow in Tailscale**, and the rest continues. On Linux, Tailscale may first want `sudo tailscale set --operator=$USER`.
2. Choose **Add a device**, which shows a QR code. On the phone, turn on Tailscale and scan it.
3. Add the page to the Home Screen from the browser's share button, and open Plyfold from the new icon. Do this before pairing: on iPhone, the icon does not share its sign-in with the browser.
4. Enter the 6 digits shown in the last step on the computer. A code works once, for 10 minutes, and ends after five wrong tries.
5. The screen on the computer then asks you to approve the phone, and lists what it may do. Leave it at read-only or allow more, and approve it.
6. To change that later, pick the phone from the list. Its page also shows when it last connected and whether it gets notifications.

To stop sharing, turn Remote off under **This computer**. That also takes back what Plyfold set up in Tailscale.

Plyfold uses port 443 of your computer's Tailscale name, or 8443 or 10443 when you already serve something else there. It leaves everything else you serve alone, and never uses an address opened to the internet with `tailscale funnel`.

## What a phone can do

| | Read-only | Read and write | Full access |
|---|---|---|---|
| Read sessions, their conversations and photos | Yes | Yes | Yes |
| See changed files and diffs | Yes | Yes | Yes |
| See the progress of workflows | Yes | Yes | Yes |
| Get notifications | Yes | Yes | Yes |
| Start a session in a folder you have worked in before, or without one, and choose the branch it starts from | | Yes | Yes |
| Rename and pin sessions, move them to the trash and back | | Yes | Yes |
| Comment on lines of a diff and send the comments to the agent | | Yes | Yes |
| See how much of a plan's limits is used | | Yes | Yes |
| Send messages and photos, name files, sessions and profiles with `@`, use slash commands | | Yes | Yes |
| Switch the mode, model and effort | | Yes | Yes |
| Stop the agent | | Yes | Yes |
| Answer permissions and questions | | Yes | Yes |
| Allow, refuse, answer and stop workflows | | Yes | Yes |
| Commit, push, pull, create a pull request and merge | | | Yes |

**Read and write is as good as running commands on your computer**, because the agent does what it is told. Allow it only for your own devices.

**Full access** adds what the Git pane does. Plyfold warns you before you give it, since a push or a merge also reaches the people you share the repository with. The phone asks before each of them, says what will happen, and does nothing while the agent is working. A commit, push, pull or merge is for the branch the phone showed you: if that changed in the meantime, it is refused.

No phone can use a terminal, edit files directly, change settings, profiles or keys, install plugins, or delete sessions for good, whatever its access. A phone without full access cannot use Git itself, but an agent that is told to push can still do so, within the permissions it is given.

A permission or workflow too long to show in full can only be refused from a phone. Allow it on the computer, where all of it can be read. When the phone and the computer both answer, the first answer counts.

### Getting around

- **Home** has what waits for you, what is working and what you last worked on. **Sessions** has all of them, with search. Touch the open tab again to go to the top.
- Pull a session to the left to pin it or move it to the trash, or hold it for its menu. The same is in the menu of an open session. Moving to the trash can be undone.
- With full access, the changes page shows the branch and the next step for it, such as **Commit** or **Push and create PR**. The rest is behind the button beside it.
- The message box is one line until you touch it, with buttons to add something and to send. What you wrote stays in it.
- Touch a line of a diff to comment on it. The comments stay on the phone until you send them together.
- Touch a photo to open it: pinch or tap twice to zoom, pull down to close.
- To reply to a part of an answer, select it and touch **Reply to selection**. The reply button below an answer quotes all of it.
- Hold a message of yours to reply to it, copy it or put it back in the message box.
- The theme, the language and the text size are the phone's own. On iPhone the text follows the size set in iOS.

## One phone, several computers

The page on your phone can hold all your computers. You add it to the Home Screen once, from the first one.

1. On the computer to add, turn Remote on in Plyfold Remote and choose **Add a device**. It shows a code.
2. On the phone, open Settings → **Add computer**. Pick it from the list, which has the computers in your tailnet that are on, or enter its address. Then enter the code.
3. Approve the phone on that computer. What the phone may do is set on each computer.

Waiting requests from all of them are in one list, notifications come from each, and the Sessions tab switches between them. All must be in the same tailnet and have Plyfold 0.31 or later.

The phone connects to each computer directly, and none passes on what another one says. The page itself comes from the first computer, and the phone keeps a copy: when that computer is asleep, the others still work. It also keeps the last list of sessions from each computer, with titles but no conversations, to show while it connects. Removing a computer in Settings on the phone deletes its list.

## Computer to computer

Link two computers, and each can show the other's sessions in its sidebar: pick the computer in the menu at the top. New sessions start on the computer shown. They open in the same panes as your own, with the conversation, files, Git and terminals.

1. On both, turn on Remote in Plyfold Remote. Both need the same version of Plyfold, 0.32 or later.
2. On one, choose **Add a device** → **Computer** and pick the other from the list of computers in your tailnet. If it is not there, enter the address the other one shows.
3. On the other, open the same page, choose **Get a code**, and enter its 6 digits on the first.
4. Approve the request on the computer that showed the code, in Plyfold Remote or in its notifications. That links both ways, and removing it on either one unlinks both. If the other one is off, remove it there too.

**Linked computers can do everything on each other**, terminals included. Link only computers that are yours alone. Profiles, keys, plugins, settings, pairing and updates stay with each computer: the other one cannot change them.

To call the other computer something else, choose Rename in the same menu while it is shown, or use the pencil on its page in Plyfold Remote. The name is only for this computer, and `@` uses it too.

To start a session on the other computer, use the **+** beside its name, or choose it in the Computer row of a new session.

### Hand work to the other computer

Type `@` in a coding session on your computer and pick the other computer, for example `@mac-studio run the benchmarks`. The profile with the same name as your session's does the work there, else one with the same agent. To choose another, type `-` after the computer's name and pick it, as in `@mac-studio-Codex`. Your agent hands the work over, it runs in a session of its own there, and the answer comes back to your session.

- Work goes to another computer only when you name it. Each mention allows one piece of work, for that computer and one profile there. An agent cannot choose another computer by itself.
- The work runs without asking anyone, within the access your agent gives it, as other delegated sessions do. By default it can edit files in its worktree there and run only commands that read. When your agent asks for full access, which tests and builds need, you are asked first on this computer, unless your session already runs commands without asking.
- It runs in that computer's own copy of the repository: the one with the same `origin`, or with the same folder name when one of the two has none. Start a session in it there once, so Plyfold knows it.
- It starts from the current commit there. Uncommitted changes and commits you have not pushed are not in it, and Plyfold pushes and fetches nothing for you. The result names the commit it started from. Its branch stays on that computer.

### While they are connected

- Plyfold must be running on the other computer with its main window open, and the computer must be awake.
- Agents there keep working when the connection goes. The conversation is complete again once it is back. Terminals and `!commands` you started from here end with the connection.
- If you quit Plyfold here while handed-over work runs, its answer does not come back by itself. Open the session under the other computer to read it.
- After an update of one, the two stop working together until the other has the same version.

## Notifications

Turn them on under Settings on the phone. The kinds follow the notification settings on the computer. None come while you are using the computer or looking at the page.

Your computer sends them straight to the push service of the phone's browser maker (Apple, Google, Mozilla or Microsoft), which delivers them. They contain the session's title and what happened, and are encrypted for your phone. The service can see when something was sent and to which phone, but not what it says.

## What leaves your computer

- What you open on the phone travels over your tailnet, encrypted between your devices.
- Notifications pass through the push service, as described above.
- Tailscale's own service coordinates the connection. Certificates for its HTTPS addresses are recorded in public certificate logs, including the name of your computer in your tailnet. Rename the machine in Tailscale first if its name is private.
- Nothing is sent to Plyfold's makers.

## How it is protected

- The server listens on `127.0.0.1` only. It answers requests for the computer's own tailnet name and refuses those from other sites.
- Being in the tailnet is not enough. Each device pairs with a code and is approved at the computer, then keeps a random token in a cookie that scripts cannot read. The computer stores only its hash, in `remote.json`. For a linked computer, the token that gets this one in there is kept in the credential store of the operating system.
- Two computers link only within the same tailnet, and only after each has proved to the other that it knows the code. The code itself is never sent, and nothing that gives access is sent before that proof. The computer you add gets access to this one once the link is saved. If linking does not finish, its place in the list of devices is removed, at the latest when Plyfold next starts.
- A computer answers the page of another one only within the same tailnet, and only for a phone that paired with it from that page. Each computer has its own cookie, and the page has no token to give away.
- Unpairing a device, or turning Remote off, ends its open connections at once.

Whoever can unlock your phone can do what the phone may do, so keep a screen lock on it. Lost it? Pick it in Plyfold Remote, choose **Unpair**, and remove it from your tailnet.

## Troubleshooting

| Problem | What to do |
|---|---|
| Plyfold says Tailscale was not found | Install it in its usual place and choose **Check again** |
| "Tailscale refused the setup" | The message below it says why. Plyfold tries again every half minute |
| The phone cannot open the address | Check that Tailscale is on, on both devices, and that Plyfold is running and the computer awake |
| "Cannot reach" and a computer's name | The page reconnects by itself and picks up what it missed. **Reconnect** tries at once |
| "Update Plyfold on that computer" | The two run different versions. Update the one it names |
| Another computer does not know the repository | Start a session in that repository there once |
| No notifications on iPhone | Open Plyfold from the Home Screen icon and turn them on there. Check that iOS allows them for Plyfold |

A development build listens on port 47821 and is served on 8443, so it can run beside the installed app.
