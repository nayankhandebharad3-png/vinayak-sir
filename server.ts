import express from 'express';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { initDatabase, backupDatabase } from './server/db.ts';
import { initNeonDatabase } from './server/neon.ts';
import { apiRouter } from './server/routes.ts';
import { rehydrateFromFirestore, pushAllToFirestore } from './server/firestoreService.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function startServer() {
  // 1. Initialize SQLite WAL schema
  initDatabase();

  // 2. Initialize Neon PostgreSQL (if DATABASE_URL is configured)
  initNeonDatabase().catch((e) => console.warn('[Neon Postgres] Startup check notice:', e.message));

  // 3. Immediately rehydrate all permanent data from Cloud Firestore (orders, customers, payments)
  console.log('[Startup] Restoring all permanent data from Cloud Firestore...');
  rehydrateFromFirestore()
    .then((result) => {
      console.log(`[Startup] Cloud Firestore rehydration successful:`, result);
    })
    .catch((err) => {
      console.warn(`[Startup] Initial Firestore rehydration notice:`, err.message);
    });

  const app = express();
  const server = http.createServer(app);
  const PORT = parseInt(process.env.PORT || '3000', 10);

  // High payload limits for photo uploads
  app.use(express.json({ limit: '50mb' }));
  app.use(express.urlencoded({ extended: true, limit: '50mb' }));

  // Serve persistent photos
  app.use('/uploads', express.static(path.resolve(__dirname, 'uploads')));

  // Mount backend API routes
  app.use('/api', apiRouter);

  // Guarantee /api routes NEVER fall through to Vite HTML under any circumstance
  app.all(/^\/api(\/.*)?$/, (req, res) => {
    res.status(404).json({ error: `API endpoint not found: ${req.method} ${req.originalUrl || req.url}` });
  });

  // Global error handler for API exceptions: ALWAYS return JSON, NEVER HTML
  app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
    console.error('[API Server Error]:', err);
    if (res.headersSent) return next(err);
    if (req.originalUrl?.startsWith('/api') || req.url?.startsWith('/api')) {
      return res.status(err.status || 500).json({ error: err.message || 'Internal server error' });
    }
    next(err);
  });

  // Mount Frontend (Vite in dev, dist in production)
  if (process.env.NODE_ENV === 'production') {
    app.use(express.static(path.resolve(__dirname, 'dist')));
    app.get('*', (req, res) => {
      res.sendFile(path.resolve(__dirname, 'dist', 'index.html'));
    });
  } else {
    const { createServer } = await import('vite');
    const vite = await createServer({
      server: { 
        middlewareMode: true,
        hmr: false
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  // Graceful shutdown handling to flush database WAL checkpoint
  process.on('SIGTERM', () => {
    console.log('SIGTERM received. Flushing database checkpoint...');
    backupDatabase();
    process.exit(0);
  });

  process.on('SIGINT', () => {
    console.log('SIGINT received. Flushing database checkpoint...');
    backupDatabase();
    process.exit(0);
  });

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Laundry Delivery server running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
