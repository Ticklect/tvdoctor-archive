export const metadata = { title: "Next.js authenticated market fixture" };

export default function Layout({ children }) {
  return <html lang="en"><head><link rel="stylesheet" href="/__market-style" /></head>
    <body>{children}</body></html>;
}
