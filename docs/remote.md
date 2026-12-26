# Plyfold Remote (beta)

Follow and operate your Plyfold sessions from your phone. Plyfold on your computer serves a small web app, and your phone opens it over your own private network. There is no account and no server run by Plyfold's makers: agents, code, keys and history stay on your computer.

Remote is off until you turn it on.

## What you need

- Plyfold running on the computer, and the computer awake. Plyfold does not keep it from sleeping.
- [Tailscale](https://tailscale.com) on the computer and on the phone, signed in with the same account. It connects the two and provides the HTTPS address that notifications need. MagicDNS and HTTPS certificates must be enabled for your tailnet.
- On iPhone and iPad, the page added to the Home Screen. Notifications only work from there.

## Set up

1. On the computer, open Settings → Connections and turn Remote on. Plyfold has Tailscale pass your own devices on to it (`tailscale serve`), and shows a QR code. From then on it does so by itself whenever Plyfold starts.

   The first time, Tailscale may ask you to allow this for your tailnet: choose **Allow in Tailscale**, and the rest continues. On Linux, Tailscale may first want `sudo tailscale set --operator=$USER`.
2. On the phone, turn on Tailscale and scan the QR code.
3. Add the page to the Home Screen from the browser's share button, and open Plyfold from the new icon. Do this before pairing: on iPhone, the icon does not share its sign-in with the browser.
4. Enter the 6 digits shown beside the QR code. For more devices, choose **Get a code**. A code works once, for 10 minutes, and ends after five wrong tries.
5. Approve the phone in the list of devices. It can now view.
6. To send and answer from the phone, turn on **Allow operating** for it.

To stop sharing, turn Remote off in Settings. That also takes back what Plyfold set up in Tailscale.

Plyfold uses port 443 of your computer's Tailscale name, or 8443 or 10443 when you already serve something else there. It leaves everything else you serve alone, and never uses an address opened to the internet with `tailscale funnel`.

## What a phone can do

| | View | Operate |
|---|---|---|
| Read sessions, their conversations and photos | Yes | Yes |
| See changed files and diffs | Yes | Yes |
| See the progress of workflows | Yes | Yes |
| Get notifications | Yes | Yes |
| Start a session in a folder you have worked in before | | Yes |
| Send messages and photos, name files, sessions and profiles with `@`, use slash commands | | Yes |
| Switch the mode, model and effort | | Yes |
| Stop the agent | | Yes |
| Answer permissions and questions | | Yes |
| Allow, refuse, answer and stop workflows | | Yes |

**Operating is as good as running commands on your computer**, because the agent does what it is told. Allow it only for your own devices.

No device can use a terminal, edit files directly, change settings, profiles or keys, install plugins, merge or push from the Git pane, or delete sessions. Those have no route in the server. An agent that is told to push can still do so, within the permissions it is given.

A permission or workflow too long to show in full can only be refused from a phone. Allow it on the computer, where all of it can be read. When the phone and the computer both answer, the first answer counts.

## One phone, several computers

The page on your phone can hold all your computers. You add it to the Home Screen once, from the first one.

1. On the computer to add, turn Remote on in Settings → Connections and choose **Get a code**.
2. On the phone, open Settings → **Add a computer**. Pick it from the list, which has the computers in your tailnet that are on, or enter its address. Then enter the code.
3. Approve the phone on that computer. What the phone may do is set on each computer.

Waiting requests from all of them are in one list, notifications come from each, and the Sessions tab switches between them. All must be in the same tailnet and have Plyfold 0.31 or later.

The phone connects to each computer directly, and none passes on what another one says. The page itself comes from the first computer, and the phone keeps a copy: when that computer is asleep, the others still work.

## From another computer

A second computer can work in this one's Plyfold, in a window of its own. Both need Plyfold, in the same version, and Tailscale.

1. On the computer to work on, open Settings → Connections, turn Remote on and choose **Get a code**.
2. On the other, open Settings → Connections → **Other computers** and enter the address and the code.
3. Back on the first, choose **Allow full control** for it in the list of devices.
4. On the other, choose **Open**.

The window looks like any Plyfold window, but its sessions, files, terminals and git are those of the other computer. **Full control is as good as sitting there**: allow it only for your own computers. Keys and profiles, plugins, settings, pairing and updates have no way in, and neither do the browser pane and opening files in an editor, which would appear on the other computer's screen.

If the connection drops, the window reconnects by itself and loads what it missed. Terminals opened from it end with the connection. Each computer is linked on its own; none passes another on.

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
- Being in the tailnet is not enough. Each device pairs with a code and is approved at the computer, then keeps a random token in a cookie that scripts cannot read. A linked computer keeps its token in the operating system's credential store. The computer stores only its hash, in `remote.json`.
- A computer answers the page of another one only within the same tailnet, and only for a phone that paired with it from that page. Each computer has its own cookie, and the page has no token to give away.
- Unpairing a device, or turning Remote off, ends its open connections at once.

Lost your phone? Choose **Unpair** for it in Settings → Connections, and remove it from your tailnet.

## Troubleshooting

| Problem | What to do |
|---|---|
| Settings says Tailscale was not found | Install it in its usual place and choose **Check again** |
| "Tailscale refused the setup" | The message below it says why. Plyfold tries again every half minute |
| The phone cannot open the address | Check that Tailscale is on, on both devices, and that Plyfold is running and the computer awake |
| "Cannot reach the computer. Reconnecting" | The page reconnects by itself and picks up what it missed |
| No notifications on iPhone | Open Plyfold from the Home Screen icon and turn them on there. Check that iOS allows them for Plyfold |

A development build listens on port 47821 and is served on 8443, so it can run beside the installed app.
