// Ponto de entrada: carrega o .env antes de qualquer módulo que leia process.env.
import './server/env.js';
import { startServer } from './server/app.js';

export const server = startServer();
