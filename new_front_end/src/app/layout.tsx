import type { Metadata, Viewport } from "next";
import { Hanken_Grotesk, IBM_Plex_Mono, Inter, Montserrat } from "next/font/google";
import type { ReactNode } from "react";
import { AppProviders } from "@/components/providers/app-providers";
import "./globals.css";

const inter = Inter({
  subsets: ["latin"],
  variable: "--font-inter",
});

const montserrat = Montserrat({
  subsets: ["latin"],
  variable: "--font-montserrat",
  weight: ["400", "500", "600", "700"],
});

// Front-desk (/desk) operator surface fonts — see styles/desk-theme.css.
const hankenGrotesk = Hanken_Grotesk({
  subsets: ["latin"],
  variable: "--font-hanken",
  weight: ["400", "500", "600", "700"],
});

const ibmPlexMono = IBM_Plex_Mono({
  subsets: ["latin"],
  variable: "--font-plex-mono",
  weight: ["400", "500", "600"],
});

export const metadata: Metadata = {
  title: "LEGPHEL PMS",
  description: "LEGPHEL Hotel property management system",
  // The phone app (2026-12-01): added to a phone's home screen it opens on /m and can be told of asks.
  manifest: "/manifest.webmanifest",
  // The tab's icon (2026-12-01, operator: "can it be shown a little bigger"): the cherry and its leaf from
  // edge to edge, no margin, from the HD logo.
  icons: {
    icon: [
      { url: "/favicon.png", sizes: "64x64", type: "image/png" },
      { url: "/favicon-32.png", sizes: "32x32", type: "image/png" },
    ],
    apple: "/apple-touch-icon.png",
  },
  appleWebApp: { capable: true, title: "Legphel", statusBarStyle: "default" },
  // A phone does not turn the page's numbers into phone links (they upset the page's own drawing).
  formatDetection: { telephone: false, date: false, address: false, email: false },
};

/** Same scale on localhost, LAN IP, and mobile browsers (avoids auto text inflation on network). */
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: "#7e1723",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body
        className={`${inter.variable} ${montserrat.variable} ${hankenGrotesk.variable} ${ibmPlexMono.variable} min-h-screen`}
      >
        <AppProviders>{children}</AppProviders>
      </body>
    </html>
  );
}
