# One image for both deployments: the agents (`deploy/k8s.yaml`) and the UI
# server (`deploy/ui.yaml`) run it with different commands.
FROM node:24-slim
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/client/package.json packages/client/
COPY packages/agents/package.json packages/agents/
COPY packages/ui/package.json packages/ui/
RUN pnpm install --frozen-lockfile
COPY packages ./packages
# The phone UI's page as app.js, app.css and fonts in packages/ui/src/dist.
RUN pnpm --filter @personas/ui build
ENV NODE_ENV=production PORT=9080
EXPOSE 9080
USER node
WORKDIR /app/packages/agents
CMD ["node", "--import", "tsx", "src/app.ts"]
