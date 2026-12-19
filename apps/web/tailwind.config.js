/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        canvas: '#1C1C22',
        surface: '#262630',
        slateDeep: '#15151A',
        ink: '#0B0B0F',
        textPrimary: '#F2EFE9',
        textSecondary: '#A6A4B0',
        textOnAccent: '#141418',
        accentCoral: '#F07178',
        accentLavender: '#B49BF7',
        accentMint: '#5ED3C6',
        accentYellow: '#F4D35E',
        accentPink: '#F2B5C4',
      },
      fontFamily: {
        sans: ['"Space Grotesk"', '"Plus Jakarta Sans"', 'system-ui', 'sans-serif'],
        mono: ['"JetBrains Mono"', 'ui-monospace', 'SFMono-Regular', 'monospace'],
      },
      boxShadow: {
        neo: '4px 4px 0px 0px #0B0B0F',
        'neo-sm': '3px 3px 0px 0px #0B0B0F',
      },
    },
  },
  plugins: [],
};
