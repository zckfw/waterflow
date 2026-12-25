import { ComputerView } from './components/ComputerView';
import { ControllerView } from './components/ControllerView';

function isControllerRoute(pathname: string): boolean {
  return pathname === '/c' || pathname === '/c/' || pathname === '/control';
}

export function App() {
  if (isControllerRoute(window.location.pathname)) {
    return <ControllerView />;
  }
  return <ComputerView />;
}
