// Sample data for one user, Ana, who runs product at Acme (product: Orbit).
import type {WorldData} from "@personas/client/world";

export const sampleWorld: WorldData = {
  inbox: [
    {
      id: "e1",
      from: "lena@bigco.example",
      subject: "Renewal: Q1 pricing by Friday?",
      body: "Hi Ana, we're planning our Q1 budget. Could you send the renewal pricing for 40 seats by Friday? Thanks, Lena",
      newsletter: false,
    },
    {
      id: "e2",
      from: "news@techweekly.example",
      subject: "This week in AI agents",
      body: "Ten launches you missed this week...",
      newsletter: true,
    },
    {
      id: "e3",
      from: "sam@acme.example",
      subject: "Launch checklist review",
      body: "Can we review the Orbit 2.0 launch checklist tomorrow? 30 minutes is enough.",
      newsletter: false,
    },
    {
      id: "e4",
      from: "digest@productdigest.example",
      subject: "Product Digest #212",
      body: "Pricing pages that convert, and more.",
      newsletter: true,
    },
  ],
  calendar: [
    {title: "Team standup", date: "2026-12-01", start: "09:00", minutes: 30},
    {title: "Design review", date: "2026-12-01", start: "13:00", minutes: 60},
  ],
  slack: [
    {
      channel: "launch",
      ts: "1.0",
      user: "sam",
      text: "Orbit 2.0 launch is Dec 8. Pricing page still TBD.",
    },
    {
      channel: "launch",
      ts: "2.0",
      user: "mia",
      text: "Heard Northwind changed their pricing?",
      threadTs: "1.0",
    },
  ],
  issues: [
    {
      number: 41,
      title: "Export fails on files over 10 MB",
      body: "Repro: export a 12 MB project.",
      comments: [],
    },
    {number: 42, title: "Dark mode", body: "Please.", comments: []},
  ],
  web: [
    {
      url: "https://northwind.example/pricing",
      title: "Northwind pricing",
      text: "Northwind Pro: $29 per user per month (was $25). New: AI assistant included in Pro.",
    },
    {
      url: "https://zephyr.example/pricing",
      title: "Zephyr pricing",
      text: "Zephyr Team: $19 per user per month. Free plan for up to 3 users.",
    },
    {
      url: "https://kite.example/changelog",
      title: "Kite changelog",
      text: "Kite 4.2: offline mode, Slack integration. Pricing unchanged at $22 per user.",
    },
  ],
};
