import { buildApp } from "./app";

const app = buildApp();

async function start(): Promise<void> {
  try {
    await app.listen({
      port: Number(process.env.PORT ?? 3001),
      host: "127.0.0.1",
    });
  } catch (error) {
    app.log.error(error);
    process.exitCode = 1;
  }
}

void start();
