import { ComputerView } from './ui/ComputerView';
import { ControllerView } from './ui/ControllerView';

function isControllerRoute(pathname: string): boolean {
  return pathname === '/c' || pathname === '/c/' || pathname === '/control';
}

export function App() {
  if (isControllerRoute(window.location.pathname)) {
    return <ControllerView />;
  }
  return <ComputerView />;
}
