import Navbar from "../components/Navbar";
import HeroSection from "../components/HeroSection";
import ServicesSection from "../components/ServicesSection";
import TherapistsSection from "@/components/TherapistsSection";
import PricingSection from "../components/PricingSection";
import AboutSection from "../components/AboutSection";
import ContactSection from "../components/ContactSection";
import Footer from "../components/Footer";

// Canonical, Open Graph tags and structured data are written into the HTML by
// the server (seo.js), so crawlers that don't run JavaScript see them too.
const Index = () => (
  <>
    <Navbar />
    <HeroSection />
    <ServicesSection />
    <TherapistsSection />
    <PricingSection />
    <AboutSection />
    <ContactSection />
    <Footer />
  </>
);

export default Index;
