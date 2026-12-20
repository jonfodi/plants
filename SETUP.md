# Setup guide

About 30 minutes, once. You need a computer with [Node.js](https://nodejs.org) 20 or newer, your Gmail account, and a free Cloudflare account.

The order matters a little: Google first (to get a client ID), then the setup script (which deploys and prints your app's address), then one last step back in Google.

---

## 1. Google Cloud: create the sign-in client (about 10 minutes)

1. Go to [console.cloud.google.com](https://console.cloud.google.com), signed in with your Gmail. Create a new project, e.g. **Planting back office**.
2. Turn on two APIs. Open **APIs & Services → Library**, search for each, and click **Enable**:
   - **Google Drive API**
   - **Google Docs API**
3. Set up the consent screen. Open **Google Auth Platform** (in older consoles: **APIs & Services → OAuth consent screen**) and click **Get started**:
   - App name: your business name. Support email: your Gmail.
   - Audience: **External**.
   - Contact email: your Gmail. Finish and create.
4. Add the permissions. Under **Data Access**, choose **Add or remove scopes** and add these three, then save:
   - `openid`
   - `.../auth/userinfo.email`
   - `.../auth/drive.file` (lets the app see and edit only the files it creates)
5. Publish the app. Under **Audience**, click **Publish app** so the status reads **In production**.
   This matters: in "Testing" mode Google signs you out of the app every 7 days.
   If Google later shows a "Google hasn't verified this app" screen, that's expected for a one-person app: choose **Advanced → Go to (app name)**.
6. Create the client. Under **Clients**, click **Create client**:
   - Application type: **Web application**. Name: anything.
   - Leave the redirect URIs empty for now; you add one in step 4 below.
   - Click **Create**, then copy the **Client ID** and **Client secret** somewhere safe for the next step. (The secret may only be shown once.)

## 2. Cloudflare account (2 minutes)

Create a free account at [dash.cloudflare.com](https://dash.cloudflare.com/sign-up). That's all; the setup script does the rest.

## 3. Run the setup script (about 5 minutes)

Unzip the project, open a terminal in its folder, and run:

```bash
npm install
npm run setup
```

The script asks for your Gmail address, your business name, and the Google client ID. It then:

- opens your browser so you can log in to Cloudflare (first time only)
- creates the database
- applies the database schema
- deploys the app
- asks for the Google client secret and stores it as a Cloudflare secret (it is never saved in the project files)

If this is your first Worker, Cloudflare asks you to pick a `workers.dev` subdomain. Your app's address will look like `https://planting-backoffice.<your-subdomain>.workers.dev`. Paste it back in when the script asks.

## 4. Back in Google: add the redirect address

In Google Cloud, open **Google Auth Platform → Clients → (your client)**. Under **Authorized redirect URIs**, add:

```
https://planting-backoffice.<your-subdomain>.workers.dev/auth/google/callback
```

Save. It can take a few minutes to take effect.

## 5. Sign in to the admin screen

Open `https://planting-backoffice.<your-subdomain>.workers.dev/admin` and sign in with your Gmail. The dashboard should say **Google Drive: Connected as you@gmail.com**. It also shows the connector address for the next step.

## 6. Connect Claude (from the account you'll use)

In that Claude account, add a custom connector with this URL ([Anthropic's guide](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)):

```
https://planting-backoffice.<your-subdomain>.workers.dev/mcp
```

Click Connect. You'll see an **Allow Claude to connect?** page from your app; click **Allow and sign in with Google**, then pick your Gmail.

In the connector's tool settings you can choose which tools Claude may run without asking. A sensible start: allow the read tools freely, and require approval for `edit_document` and `unlink_document`.

### Try it

> Create a new client: Jane Henderson, 12 Oak St, Rye NY, jane@example.com. Then make a doc called "Henderson – site notes" with sections for existing plants (boxwood, hydrangea), sun and soil, and ideas.

Claude should search for an existing client, create the client and their Drive folder (`Clients/Henderson, Jane - 12 Oak St`), write the Google Doc into it, and give you the link. Then try:

> Add a plant list section to the Henderson site notes with echinacea, salvia and little bluestem.

---

## Troubleshooting

| What you see | Fix |
| --- | --- |
| Google says `redirect_uri_mismatch` | The redirect URI in step 4 must match exactly, including `https://` and `/auth/google/callback`. |
| "Not allowed: Only you@gmail.com can sign in" | You picked a different Google account. Sign in with the Gmail you gave the setup script. |
| "Drive access was not granted" | On Google's consent screen, tick every permission. |
| Claude says Google needs reconnecting | Open `/admin` and click **Reconnect Google**. |
| Claude can't connect | Check the connector URL ends in `/mcp`, and that `/admin` works first. |
| Anything else | Run `npm run logs` in the project folder, try again, and read the error that appears. |

## Updating later

After code changes: `npm run deploy`. After a new file in `migrations/`: `npm run migrate`, then deploy.
