import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Virelins — chat with your documents",
  description: "Upload your documents and ask questions. Every answer shows where it came from.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen font-sans">{children}</body>
    </html>
  );
}
