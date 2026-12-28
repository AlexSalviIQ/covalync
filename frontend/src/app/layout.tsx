import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Covalync — Instant 4-Digit Lab Clipboard",
  description:
    "Pair your phone and any lab PC with a 4-digit code to share text, code snippets, screenshots, and files up to 15 MB with zero login.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body className="bg-zinc-950 text-zinc-100 antialiased">{children}</body>
    </html>
  );
}
