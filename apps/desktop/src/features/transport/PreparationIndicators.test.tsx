import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import "../../test/testUtils";
import { PreparationIndicators } from "./PreparationIndicators";

describe("línea de estado", () => {
  it("va directa a <body>, por encima de modales y editores", () => {
    const { container } = render(<PreparationIndicators status="Algo falló" />);
    const line = screen.getByText("Algo falló").closest(".lt-status-overlay");
    expect(line?.parentElement).toBe(document.body);
    expect(container.querySelector(".lt-status-overlay")).toBeNull();
  });

  it("se cierra con la X y un aviso nuevo vuelve a salir", () => {
    const { rerender } = render(<PreparationIndicators status="Error al aplicar" />);
    fireEvent.click(screen.getByRole("button", { name: /cerrar|close/i }));
    expect(screen.queryByText("Error al aplicar")).toBeNull();

    rerender(<PreparationIndicators status="Error al aplicar" />);
    expect(screen.queryByText("Error al aplicar")).toBeNull();

    rerender(<PreparationIndicators status="Otro aviso" />);
    expect(screen.getByText("Otro aviso")).toBeTruthy();
  });

  it("tras el cierre automático el mismo aviso puede volver", () => {
    const { rerender } = render(<PreparationIndicators status="Error al aplicar" />);
    fireEvent.click(screen.getByRole("button", { name: /cerrar|close/i }));
    rerender(<PreparationIndicators status="" />);
    rerender(<PreparationIndicators status="Error al aplicar" />);
    expect(screen.getByText("Error al aplicar")).toBeTruthy();
  });
});
