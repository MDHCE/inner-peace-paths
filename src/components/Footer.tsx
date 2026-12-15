import { useSiteContent } from "@/context/SiteContent";
import siteDefaults from "@/content/site-defaults.json";

// Shared with the server (seo.js): the structured data's sameAs is built from
// these same links, so the footer and the schema cannot disagree.
const D = siteDefaults.zuglo.footer;

const Footer = () => {
  const { footer } = useSiteContent();
  const intro = footer?.intro ?? D.intro;
  const operatorHeading = footer?.operator_heading ?? "Üzemeltető";
  const operatorLines = footer?.operator_lines?.length ? footer.operator_lines : D.operator_lines;
  const followHeading = footer?.follow_heading ?? "Követés";
  const facebookUrl = footer?.facebook_url ?? D.facebook_url;
  const instagramUrl = footer?.instagram_url ?? D.instagram_url;
  const neakNumber = footer?.neak_number ?? D.neak_number;

  return (
    <footer className="bg-foreground text-primary-foreground/70 py-12">
      <div className="container mx-auto px-4">
        <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-8 mb-10">
          <div>
            <h3 className="font-display text-xl font-semibold text-primary-foreground mb-3">
              Zuglói Pszichológiai Központ
            </h3>
            <p className="text-sm leading-relaxed">{intro}</p>
          </div>
          <div>
            <h4 className="font-medium text-primary-foreground mb-3">{operatorHeading}</h4>
            <div className="text-sm space-y-1">
              {operatorLines.map((line, i) => (
                <p key={i}>{line}</p>
              ))}
            </div>
          </div>
          <div>
            <h4 className="font-medium text-primary-foreground mb-3">{followHeading}</h4>
            <div className="flex gap-4 text-sm">
              {facebookUrl && (
                <a href={facebookUrl} target="_blank" rel="noopener noreferrer" className="hover:text-primary-foreground transition-colors">
                  Facebook
                </a>
              )}
              {instagramUrl && (
                <a href={instagramUrl} target="_blank" rel="noopener noreferrer" className="hover:text-primary-foreground transition-colors">
                  Instagram
                </a>
              )}
            </div>
          </div>
        </div>
        <div className="border-t border-primary-foreground/10 pt-6 text-center text-sm">
          <p>© {new Date().getFullYear()} Zuglói Pszichológiai Központ. Minden jog fenntartva.</p>
          {neakNumber && <p className="mt-1">{neakNumber}</p>}
        </div>
      </div>
    </footer>
  );
};

export default Footer;
