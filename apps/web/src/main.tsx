import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app/App';
import { UpdatePrompt } from './app/UpdatePrompt';
import { initPwa } from './pwa';
import './styles.css';

const root = document.getElementById('root');
if (!root) throw new Error('#root가 없습니다.');
createRoot(root).render(
  <StrictMode>
    <App />
    <UpdatePrompt />
  </StrictMode>,
);
initPwa();
