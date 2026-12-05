# העדכון האקדמי היומי

אפליקציה (PWA) שמציגה כל יום את הפרסומים החדשים מ־PubMed בתחומים שנבחרו, עם קישור למסמך המקורי, סרטון קצר לכל עדכון, והתראה לטלפון בכל יום ב־10:00 שעון ישראל.

- `docs/` – האפליקציה (GitHub Pages).
- `scripts/daily.mjs` – הריצה היומית: איסוף מ־PubMed, תקצירים בעברית עם Claude (אם הוגדר `ANTHROPIC_API_KEY`), ושליחת התראות.
- `scripts/config.json` – רשימת התחומים.
- `.github/workflows/daily.yml` – תזמון הריצה.

Secrets: `PUSH_CONFIG` (הקוד שהאפליקציה מציגה אחרי "הפעל התראות"), `ANTHROPIC_API_KEY` (רשות).
