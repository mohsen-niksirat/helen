# Helen Instant Render Worker (Cloudflare Workflows)

Runs AI sofa-in-room renders asynchronously via Cloudflare Workflows so the Telegram bot responds in <100ms instead of waiting 1–3 minutes for a cron runner.

## 4-Step Deploy Guide

1. **Log in to Cloudflare:**
   ```bash
   cd cf-worker
   npm install
   npx wrangler login
   ```

2. **Set the Telegram bot token secret:**
   ```bash
   npx wrangler secret put BOT_TOKEN
   ```

3. **Set a shared bearer secret (choose a strong random string):**
   ```bash
   npx wrangler secret put WORKER_SECRET
   ```

4. **Deploy the worker:**
   ```bash
   npx wrangler deploy
   ```
   Copy the deployed `*.workers.dev` URL printed by Wrangler.

## Connect to the Telegram Bot

In your Telegram bot chat (as admin), run:

```text
/setworker https://helen-render-worker.<your-subdomain>.workers.dev <WORKER_SECRET>
```

The bot deletes your command message immediately so the secret does not remain in chat history.
