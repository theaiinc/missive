import { Routes, Route, Navigate } from "react-router-dom";
import { Layout } from "./components/Layout";
import { Inbox } from "./pages/Inbox";
import { ThreadView } from "./pages/ThreadView";
import { Search } from "./pages/Search";
import { Settings } from "./pages/Settings";
import { Rules } from "./pages/Rules";
import { Drafts } from "./pages/Drafts";
import { Admin } from "./pages/Admin";
import { Calendar } from "./pages/Calendar";
import { Chat } from "./pages/Chat";
import Social from "./pages/Social";
import { OAuthCallback } from "./pages/OAuthCallback";
import { ChatProvider } from "./hooks/useChat";
import { NotificationProvider } from "./hooks/useNotificationContext";

export function App() {
  return (
    <ChatProvider>
      <NotificationProvider>
        <Routes>
          <Route path="/oauth" element={<OAuthCallback />} />
          <Route element={<Layout />}>
            <Route path="/" element={<Navigate to="/inbox" replace />} />
            <Route path="/inbox" element={<Inbox />} />
            <Route path="/thread/:id" element={<ThreadView />} />
            <Route path="/drafts" element={<Drafts />} />
            <Route path="/search" element={<Search />} />
            <Route path="/chat" element={<Chat />} />
            <Route path="/chat/:id" element={<Chat />} />
            <Route path="/social" element={<Social />} />
            <Route path="/calendar" element={<Calendar />} />
            <Route path="/rules" element={<Rules />} />
            <Route path="/settings" element={<Settings />} />
            <Route path="/admin" element={<Admin />} />
          </Route>
        </Routes>
      </NotificationProvider>
    </ChatProvider>
  );
}