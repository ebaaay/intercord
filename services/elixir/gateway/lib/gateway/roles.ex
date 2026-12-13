defmodule Intercord.Gateway.Roles do
  @moduledoc "Discord-style permission resolution for Retro's public and member views."

  import Bitwise

  @admin 1 <<< 3
  @view 1 <<< 10
  @send 1 <<< 11
  @manage_messages 1 <<< 13
  @history 1 <<< 16
  @manage_roles 1 <<< 28
  @all (1 <<< 64) - 1

  def allowed?(bits, :history), do: includes?(bits, @view ||| @history)
  def allowed?(bits, :send), do: includes?(bits, @view ||| @history ||| @send)
  def allowed?(bits, :admin), do: includes?(bits, @admin)

  def guest_safe?(bits) do
    (String.to_integer(bits) &&& (@admin ||| @manage_messages ||| @manage_roles)) == 0
  end

  defp includes?(bits, required), do: (String.to_integer(bits) &&& required) == required

  # The anonymous reader has only @everyone and no member overrides.
  def permissions(roles, member, owner_id, overwrites) do
    ids = if member, do: member.roleIds, else: []

    base =
      Enum.reduce(["everyone" | ids], 0, fn id, bits ->
        bits ||| String.to_integer(Map.fetch!(roles, id).permissions)
      end)

    if (member != nil and member.id == owner_id) or (base &&& @admin) != 0 do
      Integer.to_string(@all)
    else
      base
      |> overwrite(overwrites, "role", ["everyone"])
      |> overwrite(overwrites, "role", ids)
      |> overwrite(overwrites, "member", if(member, do: [member.id], else: []))
      |> Integer.to_string()
    end
  end

  # All matching roles form one tier. An allow wins over a deny regardless
  # of role position or the order in the operator's file.
  defp overwrite(bits, overwrites, type, ids) do
    {allow, deny} =
      Enum.reduce(overwrites, {0, 0}, fn entry, {allow, deny} ->
        if entry.type == type and entry.id in ids do
          {allow ||| String.to_integer(entry.allow), deny ||| String.to_integer(entry.deny)}
        else
          {allow, deny}
        end
      end)

    (bits &&& bnot(deny)) ||| allow
  end
end
