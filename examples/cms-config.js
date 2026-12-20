// The demo site's content defaults and editor schema. A real site imports its own data files here.
const photo = (n, alt, caption = "") => ({ src: `/examples/img/photo${n}.svg`, alt, caption, width: 1600, height: 1000 });

export const storage = { kind: "collection", collection: "cms" };
export const drafts = { collection: "cms_drafts", submissionsCollection: "cms_submissions", param: "draft", schemaVersion: 1 };

export const defaults = {
  home: {
    hero: [photo(1, "Workshop at dawn"), photo(2, "Olive wood grain"), photo(3, "Finished bathtub")],
    en: { welcomeTitle: "Handmade wood, built to last", intro: ["Every piece starts with one tree and one idea.", "Visit the workshop or send us a note."] },
    he: { welcomeTitle: "עץ בעבודת יד, לכל החיים", intro: ["כל פריט מתחיל בעץ אחד ורעיון אחד.", "בואו לבקר בסדנה או שלחו לנו הודעה."] },
  },
  galleries: {
    items: [
      { slug: "wooden-bathtubs", en: { title: "Wooden bathtubs" }, he: { title: "אמבטיות עץ" }, photos: [photo(3, "Bathtub", "Cedar bathtub, 2025"), photo(4, "Bathtub detail", "Joinery detail"), photo(5, "Bathroom")] },
      { slug: "tables", en: { title: "Tables" }, he: { title: "שולחנות" }, photos: [photo(6, "Dining table")] },
    ],
  },
  site: {
    phone: "052-123-4567",
    instagram: "https://instagram.com/example",
    showBanner: true,
    banner: { en: "Open studio every Friday", he: "סטודיו פתוח בכל יום שישי" },
  },
  videos: { items: [{ youtubeId: "aqz-KE-bpKQ", en: { title: "Building a bathtub" }, he: { title: "בונים אמבטיה" } }] },
};

export const sections = [
  {
    id: "home",
    label: { en: "Home page", he: "דף הבית" },
    description: { en: "The hero slideshow and the welcome text.", he: "המצגת הראשית וטקסט הפתיחה." },
    page: "/examples/",
    fields: [
      { key: "hero", type: "gallery", label: { en: "Hero slideshow", he: "מצגת ראשית" }, captions: false },
      {
        type: "bilingual",
        label: { en: "Welcome", he: "פתיחה" },
        fields: [
          { key: "welcomeTitle", type: "text", label: { en: "Title", he: "כותרת" }, required: true, maxLength: 90 },
          { key: "intro", type: "paragraphs", label: { en: "Intro", he: "פסקאות פתיחה" } },
        ],
      },
    ],
  },
  {
    id: "galleries",
    label: { en: "Galleries", he: "גלריות" },
    page: "/examples/",
    fields: [
      {
        key: "items",
        type: "list",
        label: { en: "Galleries", he: "גלריות" },
        itemNoun: { en: "gallery", he: "גלריה" },
        itemLabel: "{locale}.title",
        itemImage: "photos[0]",
        defaultItem: { slug: "new-gallery", en: { title: "New gallery" }, he: { title: "גלריה חדשה" }, photos: [] },
        fields: [
          { key: "slug", type: "text", label: "Slug", required: true, help: { en: "Used in links. Letters, digits and dashes.", he: "משמש בקישורים. אותיות לועזיות, ספרות ומקפים." } },
          { type: "bilingual", label: { en: "Title", he: "כותרת" }, fields: [{ key: "title", type: "text", label: { en: "Title", he: "כותרת" } }] },
          { key: "photos", type: "gallery", label: { en: "Photos", he: "תמונות" } },
        ],
      },
    ],
  },
  {
    id: "site",
    label: { en: "Contact & banner", he: "פרטי קשר ובאנר" },
    fields: [
      { key: "phone", type: "text", label: { en: "Phone", he: "טלפון" }, dir: "ltr" },
      { key: "instagram", type: "url", label: "Instagram" },
      { key: "showBanner", type: "boolean", label: { en: "Show the banner", he: "הצגת באנר" } },
      { key: "banner", type: "bilingual", label: { en: "Banner text", he: "טקסט הבאנר" } },
    ],
  },
  {
    id: "videos",
    label: { en: "Videos", he: "סרטונים" },
    fields: [
      {
        key: "items",
        type: "list",
        itemNoun: { en: "video", he: "סרטון" },
        itemLabel: "{locale}.title",
        fields: [
          { key: "youtubeId", type: "text", label: "YouTube ID", dir: "ltr" },
          { type: "bilingual", label: { en: "Title", he: "כותרת" }, fields: [{ key: "title", type: "text", label: { en: "Title", he: "כותרת" } }] },
        ],
      },
    ],
  },
];

export const collections = [
  { name: "inquiries", label: { en: "Inquiries", he: "פניות" }, fields: [{ key: "name" }, { key: "email" }, { key: "phone" }, { key: "message", format: "multiline" }] },
  { name: "orders", label: { en: "Orders", he: "הזמנות" } },
];
