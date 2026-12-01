import NextDocument, { Html, Head, Main, NextScript } from 'next/document';

export default function Document({ nonce = '' }) {
  return (
    <Html lang="en">
      <Head nonce={nonce}>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link href="https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700;800&display=swap" rel="stylesheet" />
        <link rel="manifest" href="/manifest.json" />
        <link rel="apple-touch-icon" href="/img/mainlogo.png" />
      </Head>
      <body>
        <Main />
        <NextScript nonce={nonce} />
      </body>
    </Html>
  );
}

Document.getInitialProps = async (ctx) => {
  const initialProps = await NextDocument.getInitialProps(ctx);
  const rawNonce = ctx.req?.headers?.['x-nonce'];
  const nonce = typeof rawNonce === 'string' ? rawNonce : '';
  return { ...initialProps, nonce };
};
