import { BRAND_NAME } from "@/lib/brand";
import { SITE_URL } from "@/lib/site-url";
import type { Metadata } from "next";
import { Inter } from "next/font/google";
import "./globals.css";

const inter = Inter({
  variable: "--font-inter",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: BRAND_NAME,
  description:
    "Agenda de turnos para profesionales de la nutrición: reserva online, recordatorios y gestión de la consulta.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang="es"
      className={`${inter.variable} h-full antialiased`}
      // Smooth scrolling is on (globals.css), but Next keeps page-to-page
      // navigation instant instead of scrolling smoothly to the top.
      data-scroll-behavior="smooth"
    >
      <body className="min-h-full flex flex-col font-sans">{children}</body>
    </html>
  );
}
